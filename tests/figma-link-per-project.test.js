// Phase 2 — Figma Link Per-Project tests.
// Loads main.js with stubbed Electron / electron-store / chokidar / ag-psd /
// node-fetch / crypto so we can exercise the IPC handlers in isolation. The
// real Figma URL/scope parsing helpers are reused.

const test = require('./test-slice-helper').sliceTest(require('node:test'), 'figma-link-per-project', 3);
const assert = require('./bounded-assert');
const Module = require('module');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawnSync, fork: realChildProcessFork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createAutomaticPackageReviewCaller } = require('./package-review-ipc-helper');
const { promisify: nodePromisify } = require('util');
const {
  EDGE_TYPES,
  NODE_TYPES,
  PROVENANCE_SCHEMA_VERSION,
} = require('../provenance');
const { FIGMA_NETWORK_LIMITS } = require('../parsers/figma-network');

// Track timers created by main.js so each test can prove it exits cleanly.
const originalSetInterval = global.setInterval;
const originalClearInterval = global.clearInterval;
const originalSetTimeout = global.setTimeout;
const originalClearTimeout = global.clearTimeout;
const originalHomedir = os.homedir;
const LOCAL_STORE_PROBE_MODE = process.env.CRATE_LOCAL_STORE_PROBE || '';
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-provenance-test-home-'));
const TEST_USER_DATA = path.join(TEST_HOME, 'user-data');
const TEST_STORE_PATH = path.join(TEST_USER_DATA, 'config.json');
const STARTUP_ORPHAN_CACHE_ID = '00000000-0000-4000-8000-000000000001';
const STARTUP_ACTIVE_CACHE_ID = '00000000-0000-4000-8000-000000000002';
const STARTUP_QUARANTINE_SHAPED_ACTIVE_ID = '.crate-cleanup-777-1234567890123-abcdef123456';
const STARTUP_HARDLINK_TARGET_PATH = path.join(TEST_HOME, 'startup-hardlink-target.bin');
const TEST_CACHE_QUARANTINE_PATTERN = /^\.crate-cleanup-\d+-\d+-[0-9a-f]{12}$/i;
const activeIntervals = new Set();
const activeIntervalCallbacks = new Map();
const activeTimeouts = new Set();

let localStoreProbeTargetPath = null;
let localStoreProbeExpectedContent = null;
let localStoreProbeExpectedMode = null;
let originalFchmodSync = null;

if (LOCAL_STORE_PROBE_MODE === 'config-symlink') {
  fs.mkdirSync(TEST_USER_DATA, { recursive: true, mode: 0o700 });
  localStoreProbeTargetPath = path.join(TEST_HOME, 'outside-config.json');
  localStoreProbeExpectedContent = '{"sentinel":"config-target"}';
  fs.writeFileSync(localStoreProbeTargetPath, localStoreProbeExpectedContent, { mode: 0o600 });
  localStoreProbeExpectedMode = fs.statSync(localStoreProbeTargetPath).mode & 0o777;
  fs.symlinkSync(localStoreProbeTargetPath, TEST_STORE_PATH);
} else if (LOCAL_STORE_PROBE_MODE === 'config-hardlink') {
  fs.mkdirSync(TEST_USER_DATA, { recursive: true, mode: 0o700 });
  localStoreProbeTargetPath = path.join(TEST_HOME, 'outside-hardlinked-config.json');
  localStoreProbeExpectedContent = '{"sentinel":"hardlink-target"}';
  fs.writeFileSync(localStoreProbeTargetPath, localStoreProbeExpectedContent, { mode: 0o644 });
  fs.chmodSync(localStoreProbeTargetPath, 0o644);
  localStoreProbeExpectedMode = fs.statSync(localStoreProbeTargetPath).mode & 0o777;
  fs.linkSync(localStoreProbeTargetPath, TEST_STORE_PATH);
} else if (LOCAL_STORE_PROBE_MODE === 'userdata-symlink') {
  const outsideUserData = path.join(TEST_HOME, 'outside-user-data');
  fs.mkdirSync(outsideUserData, { recursive: true, mode: 0o700 });
  localStoreProbeTargetPath = path.join(outsideUserData, 'config.json');
  localStoreProbeExpectedContent = '{"sentinel":"userdata-target"}';
  fs.writeFileSync(localStoreProbeTargetPath, localStoreProbeExpectedContent, { mode: 0o600 });
  localStoreProbeExpectedMode = fs.statSync(localStoreProbeTargetPath).mode & 0o777;
  fs.symlinkSync(outsideUserData, TEST_USER_DATA);
} else if (LOCAL_STORE_PROBE_MODE === 'permission-failure') {
  fs.mkdirSync(TEST_USER_DATA, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TEST_STORE_PATH, '{}', { mode: 0o600 });
  originalFchmodSync = fs.fchmodSync;
  fs.fchmodSync = () => {
    const error = new Error('permission denied');
    error.code = 'EACCES';
    throw error;
  };
} else {
  fs.writeFileSync(STARTUP_HARDLINK_TARGET_PATH, 'startup hardlink target', { mode: 0o644 });
  fs.chmodSync(STARTUP_HARDLINK_TARGET_PATH, 0o644);
  for (const category of ['figma-assets', 'presentation-assets']) {
    const orphanDir = path.join(TEST_HOME, '.crate', category, STARTUP_ORPHAN_CACHE_ID);
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'stale-cache.bin'), 'stale cache');
  }
}
os.homedir = () => TEST_HOME;

global.setInterval = function trackedSetInterval(fn, delay, ...args) {
  const timer = originalSetInterval(fn, delay, ...args);
  activeIntervals.add(timer);
  activeIntervalCallbacks.set(timer, { fn, delay, args });
  return timer;
};

global.clearInterval = function trackedClearInterval(timer) {
  activeIntervals.delete(timer);
  activeIntervalCallbacks.delete(timer);
  return originalClearInterval(timer);
};

// PR-7: timeout callbacks are recorded too, so a test can fire the shared
// Figma request scheduler's timer.
const activeTimeoutCallbacks = new Map();

global.setTimeout = function trackedSetTimeout(fn, delay, ...args) {
  let timer;
  const wrapped = (...wrappedArgs) => {
    activeTimeouts.delete(timer);
    activeTimeoutCallbacks.delete(timer);
    return fn(...wrappedArgs);
  };
  timer = originalSetTimeout(wrapped, delay, ...args);
  activeTimeouts.add(timer);
  activeTimeoutCallbacks.set(timer, { fn, delay, args });
  return timer;
};

global.clearTimeout = function trackedClearTimeout(timer) {
  activeTimeouts.delete(timer);
  activeTimeoutCallbacks.delete(timer);
  return originalClearTimeout(timer);
};

// The armed timer of the shared Figma request scheduler (plan PR-7), which
// replaced the per-project 60 s interval.
function figmaSchedulerTimers() {
  return [...activeTimeoutCallbacks.values()].filter(entry => entry.fn && entry.fn.name === 'figmaRequestSchedulerFire');
}

function clearTrackedTimers() {
  for (const timer of [...activeIntervals]) {
    global.clearInterval(timer);
  }
  for (const timer of [...activeTimeouts]) {
    global.clearTimeout(timer);
  }
}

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

// PR-7 fix round 3 (D5): the key of Crate's local rate-limit records is
// protected with safeStorage.  This stand-in is reversible so tests can key
// file hashes the way the app does; `fakeSafeStorageAvailable` turns it off.
let fakeSafeStorageAvailable = true;
let fakeQuotaSecretHex = null;
const fakeSafeStorage = {
  isEncryptionAvailable: () => fakeSafeStorageAvailable,
  encryptString(text) {
    if (/^[0-9a-f]{64}$/.test(text)) fakeQuotaSecretHex = text;
    return Buffer.from(`fake-safe:${text}`, 'utf8');
  },
  decryptString(buffer) {
    const text = Buffer.from(buffer).toString('utf8');
    if (!text.startsWith('fake-safe:')) throw new Error('undecryptable');
    const value = text.slice('fake-safe:'.length);
    if (/^[0-9a-f]{64}$/.test(value)) fakeQuotaSecretHex = value;
    return value;
  },
};

const electronStub = {
  safeStorage: fakeSafeStorage,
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

const { projectStatusLookup } = require('./fake-store-status');
// In-memory electron-store double.
const fakeStoreSetHistory = [];
// PR-4: the 10k import test turns the deep-copied write history off.
let recordFakeStoreHistory = true;
let fakeStoreInstance = null;
let fakeStoreOptions = null;
let fakeStoreConstructed = false;
let armProjectsReadFailureAfterSet = false;
let remainingProjectsReadFailures = 0;
let initializedStoreFileMode = null;
let initializedUserDataMode = null;
let cleanupSentinelCounter = 0;
class FakeStore {
  constructor(opts = {}) {
    fakeStoreConstructed = true;
    fakeStoreOptions = opts;
    this.path = LOCAL_STORE_PROBE_MODE === 'store-path-mismatch'
      ? path.join(TEST_HOME, 'unexpected-config.json')
      : TEST_STORE_PATH;
    fs.mkdirSync(TEST_USER_DATA, { recursive: true });
    fs.writeFileSync(this.path, '{}', { mode: 0o666 });
    fs.chmodSync(this.path, 0o666);
    this.data = JSON.parse(JSON.stringify(opts.defaults || {}));
    if (LOCAL_STORE_PROBE_MODE === 'malformed-settings') {
      this.data.settings = null;
    }
    if (LOCAL_STORE_PROBE_MODE === 'multiple-watching-projects') {
      this.data.projects = [
        {
          id: 'startup-older-watching',
          name: 'Older Watching',
          type: 'branding',
          status: 'watching',
          createdAt: 100,
          watchStartedAt: 1000,
          files: [{ id: 'older-file', path: '/synthetic/older.ai', name: 'older.ai', ext: '.ai' }],
          pendingFiles: [{ id: 'older-pending', path: '/synthetic/review.ai', name: 'review.ai', ext: '.ai' }],
          figmaTrackedFiles: [{ key: 'OLDERFIGMA', scopeMode: 'current-page' }],
        },
        {
          id: 'startup-newer-watching',
          name: 'Newer Watching',
          type: 'branding',
          status: 'watching',
          createdAt: 200,
          watchStartedAt: 2000,
          files: [{ id: 'newer-file', path: '/synthetic/newer.ai', name: 'newer.ai', ext: '.ai' }],
          pendingFiles: [],
          figmaTrackedFiles: [],
        },
        {
          id: 'startup-paused',
          name: 'Already Paused',
          type: 'branding',
          status: 'paused',
          createdAt: 300,
          watchStartedAt: 3000,
          files: [{ id: 'paused-file', path: '/synthetic/paused.ai', name: 'paused.ai', ext: '.ai' }],
          pendingFiles: [],
          figmaTrackedFiles: [],
        },
      ];
    }
    // As on the app's SQLite store, a currency check looks up one status
    // instead of reading and normalizing every stored project.
    this.getProjectStatusById = projectStatusLookup(() => this.data.projects);
    fakeStoreInstance = this;
  }
  get(key, fallback) {
    if (key === 'projects' && remainingProjectsReadFailures > 0) {
      remainingProjectsReadFailures--;
      throw new Error('simulated config read failure');
    }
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
      if (recordFakeStoreHistory) fakeStoreSetHistory.push({ key: null, value: JSON.parse(JSON.stringify(key)) });
      return;
    }
    const parts = key.split('.');
    let cur = this.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    if (key === 'projects' && armProjectsReadFailureAfterSet) {
      armProjectsReadFailureAfterSet = false;
      remainingProjectsReadFailures = 1;
    }
    if (recordFakeStoreHistory) fakeStoreSetHistory.push({ key, value: JSON.parse(JSON.stringify(value)) });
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
setStub('electron-store', () => FakeStore);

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

let fetchHandler = async () => ({ ok: false, status: 500, json: async () => ({}) });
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
class TestFigmaParser extends RealFigmaParser {
  async getStoredToken() {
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
let mainLoadError = null;
// One read-only accessor appended to main.js as it is compiled (the file on disk is unchanged), so
// the tests can wait for the serialized project cache cleanup queue itself instead of a fixed time.
const mainCompile = Module.prototype._compile;
Module.prototype._compile = function compileWithCleanupQueueAccessor(content, filename) {
  if (filename === mainPath) {
    content += '\n;globalThis.__crateTestProjectCacheCleanupQueue = () => projectCacheCleanupQueue;\n';
    // PR #385: whether a project's first Figma import is running (read-only).
    content += '\n;globalThis.__crateTestFigmaFirstImportRunning = (id) => figmaFirstImportRuns.has(id);\n';
    // #384 fix c3 (Neon/Fable Group B): the shared scheduler's existing
    // resetBudget(), so a test that fires the 60 s tick with no time elapsed
    // starts that tick with the budget it was written under.
    content += '\n;globalThis.__crateTestResetFigmaBudget = () => figmaRequestScheduler.resetBudget();\n';
    // PR-4 structural round (Astra r4 probe): a test may hold Package Review
    // preparation at its locator refresh.  Unset, the original is called
    // directly, with no extra turn.
    content += '\n;{ const original = refreshWorkingSourceLocators; refreshWorkingSourceLocators = function (id, ...rest) {' +
      ' const wait = globalThis.__crateTestReviewLocatorWait && globalThis.__crateTestReviewLocatorWait(id);' +
      ' return wait ? Promise.resolve(wait).then(() => original(id, ...rest)) : original(id, ...rest); }; }\n';
  }
  return mainCompile.call(this, content, filename);
};
try {
  require(mainPath);
} catch (error) {
  mainLoadError = error;
} finally {
  Module.prototype._compile = mainCompile;
}

if (!LOCAL_STORE_PROBE_MODE && !mainLoadError && fakeStoreInstance) {
  for (const activeId of [STARTUP_ACTIVE_CACHE_ID, STARTUP_QUARANTINE_SHAPED_ACTIVE_ID]) {
    fakeStoreInstance.data.projects.push({ id: activeId });
    for (const category of ['figma-assets', 'presentation-assets']) {
      const projectDir = path.join(TEST_HOME, '.crate', category, activeId);
      fs.mkdirSync(projectDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(projectDir, 0o755);
      const cacheFile = path.join(projectDir, 'active-cache.bin');
      fs.writeFileSync(cacheFile, 'active cache', { mode: 0o644 });
      fs.chmodSync(cacheFile, 0o644);
      if (activeId === STARTUP_ACTIVE_CACHE_ID && category === 'figma-assets' && process.platform !== 'win32') {
        fs.linkSync(STARTUP_HARDLINK_TARGET_PATH, path.join(projectDir, 'hardlinked-cache.bin'));
        fs.symlinkSync(STARTUP_HARDLINK_TARGET_PATH, path.join(projectDir, 'symlinked-cache.bin'));
      }
    }
  }
}

if (LOCAL_STORE_PROBE_MODE) {
  if (originalFchmodSync) fs.fchmodSync = originalFchmodSync;
  const targetUntouched = localStoreProbeTargetPath
    ? fs.readFileSync(localStoreProbeTargetPath, 'utf8') === localStoreProbeExpectedContent
    : true;
  const targetModeUnchanged = localStoreProbeTargetPath && localStoreProbeExpectedMode !== null
    ? (fs.statSync(localStoreProbeTargetPath).mode & 0o777) === localStoreProbeExpectedMode
    : true;
  process.stdout.write(`CRATE_LOCAL_STORE_PROBE_RESULT=${JSON.stringify({
    startupRejected: !!mainLoadError,
    storeConstructed: fakeStoreConstructed,
    storageErrorShown: storageErrorMessages.length === 1,
    appQuitRequested,
    errorText: storageErrorMessages.map(item => `${item.title} ${item.message}`).join(' '),
    targetUntouched,
    targetModeUnchanged,
    projects: LOCAL_STORE_PROBE_MODE === 'multiple-watching-projects'
      ? fakeStoreInstance.data.projects
      : undefined,
  })}\n`);
  clearTrackedTimers();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  process.exit(0);
}

if (mainLoadError) throw mainLoadError;
assert.ok(globalThis.__crateTestProjectCacheCleanupQueue() instanceof Promise, 'main.js cache cleanup queue accessor');
initializedStoreFileMode = fs.statSync(TEST_STORE_PATH).mode & 0o777;
initializedUserDataMode = fs.statSync(TEST_USER_DATA).mode & 0o777;

// ---------- Helpers ----------
function getStore() {
  // main.js calls `new Store({ defaults: {...} })` once at import time.
  // We don't have a direct handle, so route through the IPC handlers.
  return null;
}

function runLocalStoreStartupProbe(mode) {
  const result = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, CRATE_LOCAL_STORE_PROBE: mode },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const marker = String(result.stdout || '')
    .split('\n')
    .find(line => line.startsWith('CRATE_LOCAL_STORE_PROBE_RESULT='));
  assert.ok(marker, `missing local-store probe result for ${mode}`);
  return JSON.parse(marker.slice('CRATE_LOCAL_STORE_PROBE_RESULT='.length));
}

async function callIpcRaw(channel, ...args) {
  const fn = ipcHandlers.get(channel);
  if (!fn) throw new Error(`No IPC handler registered for ${channel}`);
  return fn({ sender: existingRendererWindow.webContents, senderFrame: trustedRendererMainFrame }, ...args);
}

const callIpc = createAutomaticPackageReviewCaller(callIpcRaw);

async function getActiveFigmaPollerCount() {
  const status = await callIpc('figma:status');
  return status.activePollerCount || 0;
}

// PR-5: figma:connect returns once the token is stored; linked projects are
// checked in the background.  Waits until those checks have settled.
async function waitForFigmaLinkChecksSettled(message = 'background Figma link checks should settle') {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const status = await callIpc('figma:status');
    if ((status.linkChecksPending || 0) === 0) {
      // Let the last check's follow-up (warnings, polling start) finish.
      await new Promise(resolve => originalSetTimeout(resolve, 0));
      return;
    }
    await new Promise(resolve => originalSetTimeout(resolve, 5));
  }
  assert.equal((await callIpc('figma:status')).linkChecksPending || 0, 0, message);
}

async function waitForActiveFigmaPollerCount(expected) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const actual = await getActiveFigmaPollerCount();
    if (actual === expected) return;
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.equal(await getActiveFigmaPollerCount(), expected);
}

async function resetProjects() {
  const projects = await callIpc('projects:get-all');
  for (const project of [...projects]) {
    await callIpc('projects:delete', project.id);
  }
}

// PR-7: Crate's local rate-limit records (fix round 3, version 3) are keyed
// by HMACs of the Figma identity and of file keys.  Each test runs as its
// own Figma identity; these helpers write and read its record.
let testFigmaIdentity = null;
function ensureTestQuotaSecret() {
  if (fakeQuotaSecretHex) return;
  const hex = crypto.randomBytes(32).toString('hex');
  const secretPath = path.join(TEST_USER_DATA, 'secrets', 'figma-quota-key.bin');
  fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretPath, fakeSafeStorage.encryptString(hex), { mode: 0o600 });
}
function testQuotaHash(kind, value) {
  ensureTestQuotaSecret();
  return crypto.createHmac('sha256', Buffer.from(fakeQuotaSecretHex, 'hex')).update(`${kind}:${value}`).digest('hex').slice(0, 16);
}
function testQuotaMonth(now = Date.now()) {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}
function setFigmaTestRateLimitPolicy({
  seat = null, seatFiles = ['FIG22'], plans = {}, identity = testFigmaIdentity, cooldowns = {}, monthlyFiles = {}, readFiles = [],
} = {}) {
  const now = Date.now();
  const files = Object.fromEntries(Object.entries(plans).map(([fileKey, plan]) => [testQuotaHash('file', fileKey), { plan, at: now }]));
  const identityFiles = {};
  for (const fileKey of seat ? seatFiles : []) identityFiles[testQuotaHash('file', fileKey)] = { seat, seatAt: now, readAt: null };
  for (const fileKey of readFiles) {
    const hash = testQuotaHash('file', fileKey);
    identityFiles[hash] = { ...(identityFiles[hash] || { seat: null, seatAt: null }), readAt: now };
  }
  const monthly = {
    month: testQuotaMonth(now),
    files: Object.fromEntries(Object.entries(monthlyFiles).map(([fileKey, count]) => [testQuotaHash('file', fileKey), count])),
    planTotals: {},
  };
  fakeStoreInstance.set('figmaQuotaRecords', {
    version: 3,
    current: identity,
    files,
    identities: identity ? { [identity]: { usedAt: now, cooldowns, files: identityFiles, monthly } } : {},
    unkeyed: { cooldowns: identity ? {} : cooldowns, monthly: { month: testQuotaMonth(now), files: {}, planTotals: {} } },
  });
}
function readTestQuotaRecords() {
  return fakeStoreInstance.get('figmaQuotaRecords') || null;
}
function readTestQuotaIdentity(identity = testFigmaIdentity) {
  const records = readTestQuotaRecords();
  return records && records.identities ? records.identities[identity] || null : null;
}

// A Dev/Full seat on a Professional file (its own 429 said so): Crate may
// read it on a timer.
function openFigmaTier1ForTests(fileKey = 'FIG22') {
  setFigmaTestRateLimitPolicy({ seat: 'high', seatFiles: [fileKey], plans: { [fileKey]: 'pro' } });
}

async function cleanupProjectsAndTimers() {
  armProjectsReadFailureAfterSet = false;
  remainingProjectsReadFailures = 0;
  storedFigmaToken = null;
  nextFigmaTokenVerification = { valid: true };
  nextFigmaLinkValidation = null;
  figmaLinkValidationCalls = [];
  nextFigmaStoreResult = true;
  nextFigmaScanResult = null;
  nextFigmaScanError = null;
  lastFigmaScanOptions = null;
  figmaScanInvocationCount = 0;
  figmaScanDelayMs = 0;
  useRealFigmaAutoTrackScan = false;
  useRealFigmaLinkValidation = false;
  rendererMessages.length = 0;
  fetchHandler = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await callIpc('settings:update', 'includeDiagnosticReport', false);
  await callIpc('projects:delete-all');
  // PR-7: the rate-limit records and request budgets belong to a Figma
  // identity and outlive a test; each test starts with none, as a Figma
  // identity of its own (its own per-minute budget).
  fakeStoreInstance.delete('figmaRateLimitPolicy');
  fakeStoreInstance.delete('figmaQuotaRecords');
  fakeSafeStorageAvailable = true;
  testFigmaIdentity = crypto.randomBytes(8).toString('hex');
  nextFigmaTokenVerification = { valid: true, identity: testFigmaIdentity };
  await callIpc('figma:connect', 'cleanup-token');
  nextFigmaTokenVerification = { valid: true };
  storedFigmaToken = null;
  fakeStoreInstance.delete('figmaRequestState');
  removeUnsafeTestCacheEntries();
  await waitForCacheCleanupSettled();
  clearTrackedTimers();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  fs.mkdirSync(TEST_HOME, { recursive: true });
  fakeStoreSetHistory.length = 0;
}

test.afterEach(cleanupProjectsAndTimers);
test.after(() => {
  clearTrackedTimers();
  global.setInterval = originalSetInterval;
  global.clearInterval = originalClearInterval;
  global.setTimeout = originalSetTimeout;
  global.clearTimeout = originalClearTimeout;
  os.homedir = originalHomedir;
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

async function waitForProject(projectId, predicate, message) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const project = (await callIpc('projects:get-all')).find(p => p.id === projectId);
    if (project && predicate(project)) return project;
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  const project = (await callIpc('projects:get-all')).find(p => p.id === projectId);
  assert.ok(project && predicate(project), message);
  return project;
}

function getProvenanceEdges(project, relationType) {
  return Object.values((project.provenance && project.provenance.edges) || {})
    .filter(edge => edge && edge.relationType === relationType);
}

function getProvenanceNodes(project, type) {
  return Object.values((project.provenance && project.provenance.nodes) || {})
    .filter(node => node && node.type === type);
}

function setFigmaDownloadResponse(body = 'figma asset bytes') {
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    buffer: async () => Buffer.from(body),
    json: async () => ({}),
  });
}

function figmaApiResponse(status, payload = {}, headers = {}) {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [String(key).toLowerCase(), String(value)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders[String(name).toLowerCase()] || null;
      },
    },
    buffer: async () => Buffer.from(JSON.stringify(payload)),
    json: async () => payload,
  };
}

function setDelayedFigmaDownloadResponse(body = 'figma asset bytes', delayMs = 50) {
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  fetchHandler = async () => {
    if (startedResolve) {
      startedResolve();
      startedResolve = null;
    }
    return new Promise(resolve => {
      originalSetTimeout(() => resolve({
        ok: true,
        status: 200,
        buffer: async () => Buffer.from(body),
        json: async () => ({}),
      }), delayMs);
    });
  };
  return started;
}

function setGatedFigmaDownloadResponse(body = 'figma asset bytes') {
  let startedResolve;
  let releaseResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const released = new Promise(resolve => { releaseResolve = resolve; });
  fetchHandler = async () => {
    if (startedResolve) {
      startedResolve();
      startedResolve = null;
    }
    await released;
    return {
      ok: true,
      status: 200,
      buffer: async () => Buffer.from(body),
      json: async () => ({}),
    };
  };
  return {
    started,
    release() {
      if (!releaseResolve) return;
      releaseResolve();
      releaseResolve = null;
    },
  };
}

function modeOf(filePath) {
  return fs.statSync(filePath).mode & 0o777;
}

function projectCacheDir(category, projectId) {
  return path.join(TEST_HOME, '.crate', category, projectId);
}

function seedProjectCache(category, projectId, filename = 'cache.bin') {
  const cacheDir = projectCacheDir(category, projectId);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, filename), 'cache data');
  return cacheDir;
}

// Cache removals run on main.js's serialized cleanup queue. Tests wait for the queue to finish its
// work, not for a fixed time; the deadline is generous so a slow runner never reaches it, and
// bounded so a cleanup that hangs still fails.
const CACHE_CLEANUP_QUEUE_DEADLINE_MS = 15000;
const currentCacheCleanupQueue = () => globalThis.__crateTestProjectCacheCleanupQueue();

// Every cleanup task queued so far has finished, its warning included.
async function waitForCacheCleanupQueueIdle(message, deadline = Date.now() + CACHE_CLEANUP_QUEUE_DEADLINE_MS) {
  for (;;) {
    const tail = currentCacheCleanupQueue();
    let timer = null;
    const finished = await Promise.race([
      tail.then(() => true, () => true),
      new Promise(resolve => { timer = originalSetTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
    ]);
    originalClearTimeout(timer);
    assert.equal(finished, true, `${message} (the cleanup queue did not finish within ${CACHE_CLEANUP_QUEUE_DEADLINE_MS} ms)`);
    if (currentCacheCleanupQueue() === tail) return;
  }
}

async function waitForPathMissing(targetPath, message) {
  const deadline = Date.now() + CACHE_CLEANUP_QUEUE_DEADLINE_MS;
  while (fs.existsSync(targetPath)) {
    await waitForCacheCleanupQueueIdle(message, deadline);
    if (!fs.existsSync(targetPath) || Date.now() >= deadline) break;
    // The queue is idle and the path is still there: the task that removes it may not be queued yet.
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(targetPath), false, message);
}

async function waitForCondition(predicate, message, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, message);
}

function removeUnsafeTestCacheEntries() {
  const crateDir = path.join(TEST_HOME, '.crate');
  const paths = [crateDir, ...['figma-assets', 'presentation-assets'].map(category => path.join(crateDir, category))];
  for (const targetPath of paths) {
    try {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
}

async function drainProjectCacheCleanupQueue() {
  removeUnsafeTestCacheEntries();
  if (!Array.isArray(fakeStoreInstance.data.projects)) fakeStoreInstance.data.projects = [];
  const sentinelId = `00000000-0000-4000-8001-${String(++cleanupSentinelCounter).padStart(12, '0')}`;
  fakeStoreInstance.data.projects.push({ id: sentinelId });
  for (const category of ['figma-assets', 'presentation-assets']) {
    seedProjectCache(category, sentinelId, 'cleanup-sentinel.bin');
  }
  await callIpc('projects:delete', sentinelId);
  // The sentinel's task is queued by now, behind every earlier one.
  await waitForCacheCleanupQueueIdle('the cleanup sentinel should drain the serialized cleanup queue');
  for (const category of ['figma-assets', 'presentation-assets']) {
    assert.equal(
      fs.existsSync(projectCacheDir(category, sentinelId)),
      false,
      `${category} cleanup sentinel should drain the serialized cleanup queue`
    );
  }
  await new Promise(resolve => setImmediate(resolve));
}

async function waitForPathMode(targetPath, expectedMode, message) {
  await waitForCondition(
    () => fs.existsSync(targetPath) && modeOf(targetPath) === expectedMode,
    message
  );
}

async function waitForCacheCleanupSettled() {
  await drainProjectCacheCleanupQueue();
}

function figmaScanResult(assets, scopeEntries = []) {
  return {
    files: [{ key: 'FIG22', name: 'Brand Cloud', isTracked: true }],
    assets,
    errors: [],
    warnings: [],
    scopeEntries,
  };
}

function figmaRateLimitedScanResult(retryAfterMs = 60_000, assets = []) {
  return {
    files: [{ key: 'FIG22', name: 'Brand Cloud', isTracked: true }],
    assets,
    rateLimited: true,
    errors: [],
    warnings: [],
    scopeEntries: [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'unresolved',
      lockedPageId: null,
      lockedPageName: null,
      statusReason: 'figma-current-page-file-fetch-failed',
      warning: 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.',
      fileFetchStatus: 'failed',
      fileFetchFailureReason: 'rate-limited',
      retryAfterMs,
    }],
    candidateDiagnostics: {
      candidateCount: 1,
      candidateStrategyCounts: { primary: 1 },
      candidateSourceCounts: { 'direct-route': 1 },
      parsedScopeCounts: { withPageOrNode: 1, withoutPageOrNode: 0 },
      metadataStatusCounts: { failed: 1 },
      metadataFailureReasonCounts: { 'rate-limited': 1 },
      fileFetchStatusCounts: { failed: 1 },
      fileFetchFailureReasonCounts: { 'rate-limited': 1 },
      lockStatusCounts: { unresolved: 1 },
      statusReasonCounts: { 'figma-current-page-file-fetch-failed': 1 },
      assetResultCounts: { withAssets: 0, withoutAssets: 1 },
      retryAfterMs,
    },
    retryAfterMs,
  };
}

async function createLinkedFigmaProject(name = 'Figma Provenance') {
  const project = await callIpc(
    'projects:create',
    name,
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  storedFigmaToken = 'test-token';
  return project;
}

function establishEmptyFigmaBaseline(projectId) {
  const stored = fakeStoreInstance.data.projects.find(item => item.id === projectId);
  assert.ok(stored, 'project should exist in store');
  const now = Date.now();
  stored.figmaAssetBaselineEstablishedAt = now;
  delete stored.figmaAssetBaselinePendingAt;
  stored.assetBaseline = { schemaVersion: 1, status: 'included', decision: 'include', establishedAt: now };
  return stored;
}

async function hydrateIncludedFigmaAssets(projectId) {
  let scan = await callIpc('projects:pre-package-scan', projectId);
  while (scan && scan.figmaImport && ['started', 'running'].includes(scan.figmaImport.outcome)) {
    scan = await callIpc('projects:pre-package-scan', projectId);
  }
  return scan;
}

async function rebuildFigmaSessionViaScan(projectId) {
  storedFigmaToken = 'test-token';
  nextFigmaScanResult = figmaScanResult([], []);
  const scan = await callIpc('figma:scan-project', projectId);
  assert.equal(scan.success, true);
  return (await callIpc('projects:get-all')).find(p => p.id === projectId);
}

async function addFigmaAutoFileToProject(projectId, filePath, overrides = {}) {
  const project = (await callIpc('projects:get-all')).find(p => p.id === projectId);
  assert.ok(project, 'project should exist');
  const file = {
    id: `figma-auto-${project.files.length + 1}`,
    path: filePath,
    name: path.basename(filePath),
    ext: path.extname(filePath).toLowerCase(),
    addedAt: Date.now(),
    source: 'figma-auto',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
    figmaScopeMode: 'current-page',
    ...overrides,
  };
  project.files.push(file);
  return file;
}

function packageFolder(outputDir, projectName) {
  const dateStr = new Date().toISOString().split('T')[0];
  return path.join(outputDir, `${projectName}_${dateStr}`);
}

function rootManifestPath(outputDir, projectName) {
  return path.join(packageFolder(outputDir, projectName), 'crate-provenance.json');
}

function manifestPath(outputDir, projectName) {
  return path.join(packageFolder(outputDir, projectName), 'Crate Diagnostics', 'crate-provenance.json');
}

function readManifest(outputDir, projectName) {
  return JSON.parse(fs.readFileSync(manifestPath(outputDir, projectName), 'utf8'));
}

async function captureConsole(fn) {
  const messages = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const capture = (...args) => messages.push(args.map(arg => String(arg)).join(' '));
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  try {
    return {
      result: await fn(),
      output: messages.join('\n'),
    };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

// ---------- Tests ----------

test('local config is owner-only and startup hardens active caches while removing only orphans', async () => {
  assert.equal(fakeStoreOptions.configFileMode, 0o600);
  assert.equal(initializedStoreFileMode, 0o600);
  assert.equal(initializedUserDataMode, 0o700);

  for (const category of ['figma-assets', 'presentation-assets']) {
    await waitForPathMissing(
      projectCacheDir(category, STARTUP_ORPHAN_CACHE_ID),
      `${category} startup orphan should be removed`
    );
    for (const activeId of [STARTUP_ACTIVE_CACHE_ID, STARTUP_QUARANTINE_SHAPED_ACTIVE_ID]) {
      const activeDir = projectCacheDir(category, activeId);
      const activeFile = path.join(activeDir, 'active-cache.bin');
      await waitForPathMode(activeDir, 0o700, `${category} active cache directory should be owner-only`);
      await waitForPathMode(activeFile, 0o600, `${category} active cache file should be owner-only`);
      assert.equal(fs.existsSync(activeDir), true, `${category} active cache should be retained`);
    }
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.readFileSync(STARTUP_HARDLINK_TARGET_PATH, 'utf8'), 'startup hardlink target');
    assert.equal(modeOf(STARTUP_HARDLINK_TARGET_PATH), 0o644, 'startup hard-link target mode must remain unchanged');
    assert.equal(
      fs.existsSync(path.join(projectCacheDir('figma-assets', STARTUP_ACTIVE_CACHE_ID), 'hardlinked-cache.bin')),
      false,
      'startup hardening should unlink an unsafe cache hard link without touching its target'
    );
    assert.equal(
      fs.existsSync(path.join(projectCacheDir('figma-assets', STARTUP_ACTIVE_CACHE_ID), 'symlinked-cache.bin')),
      false,
      'startup hardening should unlink an unsafe cache symlink without touching its target'
    );
  }
});

test('local config preflight shows a privacy-safe native error before store access', () => {
  for (const mode of ['config-symlink', 'config-hardlink', 'userdata-symlink', 'permission-failure']) {
    const result = runLocalStoreStartupProbe(mode);
    assert.equal(result.startupRejected, false, `${mode} should use the native startup-error path`);
    assert.equal(result.storeConstructed, false, `${mode} should stop before electron-store reads config`);
    assert.equal(result.storageErrorShown, true, `${mode} should show a native storage error`);
    assert.equal(result.appQuitRequested, true, `${mode} should quit cleanly after the error`);
    assert.equal(result.targetUntouched, true, `${mode} should not alter an unrelated target`);
    assert.equal(result.targetModeUnchanged, true, `${mode} should not chmod an unrelated target`);
    assert.equal(result.errorText.includes(TEST_HOME), false, `${mode} should not expose local paths`);
  }
});

test('local config rejects an unexpected electron-store path with the same native error', () => {
  for (const mode of ['store-path-mismatch', 'malformed-settings']) {
    const result = runLocalStoreStartupProbe(mode);
    assert.equal(result.startupRejected, false, `${mode} should use the native startup-error path`);
    assert.equal(result.storeConstructed, true, `${mode} should be rejected after store construction`);
    assert.equal(result.storageErrorShown, true, `${mode} should show a native storage error`);
    assert.equal(result.appQuitRequested, true, `${mode} should quit cleanly after the error`);
    assert.equal(result.errorText.includes(TEST_HOME), false, `${mode} should not expose local paths`);
  }
});

test('startup keeps only the most recently active Watching project without deleting project state', () => {
  const result = runLocalStoreStartupProbe('multiple-watching-projects');
  assert.equal(result.storageErrorShown, false);
  assert.equal(result.appQuitRequested, false);
  assert.equal(result.projects.filter(project => project.status === 'watching').length, 1);

  const older = result.projects.find(project => project.id === 'startup-older-watching');
  const newer = result.projects.find(project => project.id === 'startup-newer-watching');
  const paused = result.projects.find(project => project.id === 'startup-paused');

  assert.equal(older.status, 'paused');
  assert.deepEqual(older.files.map(file => file.id), ['older-file']);
  assert.deepEqual(older.pendingFiles.map(file => file.id), ['older-pending']);
  assert.deepEqual(older.figmaTrackedFiles.map(file => file.key), ['OLDERFIGMA']);
  assert.equal(newer.status, 'watching');
  assert.equal(newer.watchStartedAt, 2000);
  assert.deepEqual(newer.files.map(file => file.id), ['newer-file']);
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.files.map(file => file.id), ['paused-file']);
});

test('deleting one project removes only its caches while preserving active and unrelated cache directories', async () => {
  const deletedProject = await callIpc('projects:create', 'Delete cache project');
  const activeProject = await callIpc('projects:create', 'Keep cache project');
  const orphanId = '00000000-0000-4000-8000-000000999999';
  const unrecognizedCacheId = 'not-a-crate-project-cache';
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cache-outside-'));
  const outsideFile = path.join(outsideDir, 'keep.txt');
  fs.writeFileSync(outsideFile, 'keep');

  try {
    for (const category of ['figma-assets', 'presentation-assets']) {
      seedProjectCache(category, deletedProject.id);
      seedProjectCache(category, activeProject.id);
      seedProjectCache(category, orphanId);
      seedProjectCache(category, unrecognizedCacheId);
    }
    fs.symlinkSync(outsideDir, path.join(projectCacheDir('figma-assets', deletedProject.id), 'outside-link'));

    await callIpc('projects:delete', deletedProject.id);

    for (const category of ['figma-assets', 'presentation-assets']) {
      await waitForPathMissing(
        projectCacheDir(category, deletedProject.id),
        `${category} deleted-project cache should be removed`
      );
      assert.equal(fs.existsSync(projectCacheDir(category, activeProject.id)), true);
      assert.equal(fs.existsSync(projectCacheDir(category, orphanId)), true);
      assert.equal(fs.existsSync(projectCacheDir(category, unrecognizedCacheId)), true);
    }
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep');

    await callIpc('projects:delete-all');
    for (const category of ['figma-assets', 'presentation-assets']) {
      await waitForPathMissing(
        projectCacheDir(category, orphanId),
        `${category} startup/delete-all orphan sweep should remove stale project caches`
      );
    }
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('deferred project cache cleanup rechecks current projects immediately before quarantine', async () => {
  const project = await callIpc('projects:create', 'Reused project cache id');
  const restoredProject = JSON.parse(JSON.stringify(project));
  const cacheDir = seedProjectCache('figma-assets', project.id);
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cache-batch-outside-'));
  const outsideFile = path.join(outsideDir, 'keep.txt');
  fs.writeFileSync(outsideFile, 'keep', { mode: 0o644 });
  const outsideFileInitialMode = process.platform === 'win32' ? null : modeOf(outsideFile);
  if (process.platform !== 'win32') {
    for (let index = 0; index < 50; index++) {
      fs.symlinkSync(outsideFile, path.join(cacheDir, `unsafe-${index}.bin`));
    }
  }
  const cacheRealPath = fs.realpathSync.native(cacheDir);
  const originalRename = fs.promises.rename;
  const originalSetImmediateForTest = global.setImmediate;
  let cleanupYieldCount = 0;
  let releaseRename;
  const renameGate = new Promise(resolve => { releaseRename = resolve; });
  let renameFinishedResolve;
  const renameFinished = new Promise(resolve => { renameFinishedResolve = resolve; });

  fs.promises.rename = async (sourcePath, destinationPath) => {
    const result = await originalRename.call(fs.promises, sourcePath, destinationPath);
    if (sourcePath === cacheRealPath && renameFinishedResolve) {
      renameFinishedResolve();
      renameFinishedResolve = null;
      await renameGate;
    }
    return result;
  };

  try {
    await callIpc('projects:delete', project.id);
    await renameFinished;
    fakeStoreInstance.data.projects.push(restoredProject);
    global.setImmediate = (fn, ...args) => {
      cleanupYieldCount += 1;
      return originalSetImmediateForTest(fn, ...args);
    };
    releaseRename();
    await waitForPathMode(cacheDir, 0o700, 'reactivated cache should be restored and hardened');
    if (process.platform !== 'win32') {
      await waitForCondition(
        () => cleanupYieldCount >= 2,
        'unsafe cache entries should still yield in bounded batches'
      );
    }

    assert.equal(fs.existsSync(cacheDir), true);
    const activeProjectIds = new Set((await callIpc('projects:get-all')).map(item => item.id));
    assert.equal(activeProjectIds.has(project.id), true);
    assert.equal(
      fs.readdirSync(path.dirname(cacheDir)).some(
        name => TEST_CACHE_QUARANTINE_PATTERN.test(name) && !activeProjectIds.has(name)
      ),
      false,
      'reactivated cache should not remain quarantined'
    );
    if (process.platform !== 'win32') {
      assert.ok(cleanupYieldCount >= 2, 'unsafe cache entries should still yield in bounded batches');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep');
      assert.equal(modeOf(outsideFile), outsideFileInitialMode);
    }
  } finally {
    releaseRename();
    global.setImmediate = originalSetImmediateForTest;
    fs.promises.rename = originalRename;
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('project cache cleanup fails closed when stored project state cannot be read', async () => {
  await waitForCacheCleanupSettled();
  const project = await callIpc('projects:create', 'Unreadable project state cache');
  const cacheDir = seedProjectCache('figma-assets', project.id);

  armProjectsReadFailureAfterSet = true;
  await callIpc('projects:delete', project.id);
  await waitForCondition(
    () => remainingProjectsReadFailures === 0,
    'cleanup should attempt the guarded project-state read'
  );
  assert.equal(fs.existsSync(cacheDir), true, 'cleanup should not guess when project state is unreadable');

  await callIpc('projects:delete-all');
  await waitForPathMissing(cacheDir, 'a later safe cleanup should remove the retained Crate cache');
});

test('project cache cleanup retries transient quarantine and removal failures', async () => {
  const project = await callIpc('projects:create', 'Retry project cache cleanup');
  const cacheDir = seedProjectCache('figma-assets', project.id);
  const cacheRealPath = fs.realpathSync.native(cacheDir);
  const originalRename = fs.promises.rename;
  const originalRm = fs.promises.rm;
  let renameAttempts = 0;
  let removalAttempts = 0;

  fs.promises.rename = async (sourcePath, destinationPath) => {
    if (sourcePath === cacheRealPath && renameAttempts++ === 0) {
      const error = new Error('cache busy');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRename.call(fs.promises, sourcePath, destinationPath);
  };
  fs.promises.rm = async (targetPath, options) => {
    if (path.basename(targetPath).startsWith('.crate-cleanup-') && removalAttempts++ === 0) {
      const error = new Error('cache busy');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRm.call(fs.promises, targetPath, options);
  };

  try {
    await callIpc('projects:delete', project.id);
    await waitForCacheCleanupQueueIdle('cache cleanup should retry transient quarantine and removal failures');
    assert.ok(renameAttempts >= 2 && removalAttempts >= 2, 'cache cleanup should retry transient quarantine and removal failures');
    await waitForCacheCleanupSettled();
    assert.equal(fs.existsSync(cacheDir), false);
    assert.ok(renameAttempts >= 2, `quarantine should retry after a transient rename failure (attempts=${renameAttempts})`);
    assert.ok(removalAttempts >= 2, `removal should retry after a transient filesystem failure (attempts=${removalAttempts})`);
  } finally {
    fs.promises.rename = originalRename;
    fs.promises.rm = originalRm;
  }
});

test('project deletion returns before cache cleanup and removes project state immediately', async () => {
  const project = await callIpc('projects:create', 'Nonblocking cache cleanup');
  const cacheDir = seedProjectCache('figma-assets', project.id);
  const cacheRealPath = fs.realpathSync.native(cacheDir);
  const originalRename = fs.promises.rename;
  let releaseRename;
  const renameGate = new Promise(resolve => { releaseRename = resolve; });
  let renameStartedResolve;
  const renameStarted = new Promise(resolve => { renameStartedResolve = resolve; });

  fs.promises.rename = async (sourcePath, destinationPath) => {
    if (sourcePath === cacheRealPath && renameStartedResolve) {
      renameStartedResolve();
      renameStartedResolve = null;
      await renameGate;
    }
    return originalRename.call(fs.promises, sourcePath, destinationPath);
  };

  try {
    const deletedProjects = await Promise.race([
      callIpc('projects:delete', project.id),
      new Promise((_, reject) => originalSetTimeout(() => reject(new Error('delete handler blocked on cache cleanup')), 100)),
    ]);
    assert.equal(deletedProjects.some(item => item.id === project.id), false);
    assert.equal((await callIpc('projects:get-all')).some(item => item.id === project.id), false);
    assert.equal(fs.existsSync(cacheDir), true);

    await renameStarted;
    releaseRename();
    await waitForPathMissing(cacheDir, 'background cleanup should remove the deleted-project cache');
  } finally {
    releaseRename();
    fs.promises.rename = originalRename;
  }
});

test('permanent cache removal failure is reported and retained for a later retry', async () => {
  const project = await callIpc('projects:create', 'Deferred cache retry');
  const cacheDir = seedProjectCache('figma-assets', project.id);
  const categoryDir = path.dirname(cacheDir);
  const originalRm = fs.promises.rm;
  let removalAttempts = 0;

  fs.promises.rm = async (targetPath, options) => {
    if (path.basename(targetPath).startsWith('.crate-cleanup-')) {
      removalAttempts += 1;
      const error = new Error('cache busy');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRm.call(fs.promises, targetPath, options);
  };

  try {
    const captured = await captureConsole(async () => {
      await callIpc('projects:delete', project.id);
      // Its warning comes from the task's own handler, before the queue moves on.
      await waitForCacheCleanupQueueIdle('cache removal should exhaust its bounded retries');
      assert.ok(removalAttempts >= 4, 'cache removal should exhaust its bounded retries');
    });

    assert.match(captured.output, /deferred cache cleanup could not complete/);
    assert.equal(fs.existsSync(cacheDir), false);
    const quarantineName = fs.readdirSync(categoryDir).find(name => TEST_CACHE_QUARANTINE_PATTERN.test(name));
    assert.ok(quarantineName, 'failed cleanup should retain a private quarantine for the next retry');
  } finally {
    fs.promises.rm = originalRm;
  }

  await callIpc('projects:delete-all');
  await waitForCacheCleanupSettled();
});

test('project cache cleanup refuses a symlinked cache category without touching its target', async () => {
  const project = await callIpc('projects:create', 'Symlink cache project');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cache-root-outside-'));
  const outsideProjectDir = path.join(outsideDir, project.id);
  const outsideFile = path.join(outsideProjectDir, 'keep.txt');

  try {
    fs.mkdirSync(outsideProjectDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'keep');
    fs.mkdirSync(path.join(TEST_HOME, '.crate'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(TEST_HOME, '.crate', 'figma-assets'));
    const presentationDir = seedProjectCache('presentation-assets', project.id);

    await callIpc('projects:delete', project.id);

    await waitForPathMissing(presentationDir, 'safe presentation cache should be removed');
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep');
    assert.equal(fs.lstatSync(path.join(TEST_HOME, '.crate', 'figma-assets')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('deleting a project during an in-flight Figma download removes the late cache write', async () => {
  const project = await createLinkedFigmaProject('Delete in-flight Figma cache');
  establishEmptyFigmaBaseline(project.id);
  const downloadGate = setGatedFigmaDownloadResponse('late figma cache');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/late.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-late',
    imageRef: 'img-late',
    name: 'Late Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const scanPromise = callIpc('figma:scan-project', project.id);
  await downloadGate.started;
  await callIpc('projects:delete', project.id);
  downloadGate.release();
  await scanPromise;

  await waitForPathMissing(
    projectCacheDir('figma-assets', project.id),
    'late Figma cache should be removed after the deleted project scan settles'
  );
  assert.equal((await callIpc('projects:get-all')).some(item => item.id === project.id), false);
});

test('a delayed Figma download from an old A activation cannot mutate or cache after A to B to A', async () => {
  const first = await createLinkedFigmaProject('Delayed Figma Activation A');
  establishEmptyFigmaBaseline(first.id);
  const cacheDir = projectCacheDir('figma-assets', first.id);
  const cacheEntriesBefore = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [];
  const downloadGate = setGatedFigmaDownloadResponse('stale activation figma cache');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/stale-activation.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-stale-activation',
    imageRef: 'img-stale-activation',
    name: 'Stale Activation Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const staleScan = callIpc('figma:scan-project', first.id);
  await downloadGate.started;

  storedFigmaToken = null;
  const second = await callIpc('projects:create', 'Delayed Figma Activation B');
  await callIpc('projects:start-watching', first.id);
  downloadGate.release();
  await staleScan;
  await new Promise(resolve => originalSetTimeout(resolve, 30));

  const projects = await callIpc('projects:get-all');
  const firstFresh = projects.find(project => project.id === first.id);
  const secondFresh = projects.find(project => project.id === second.id);
  assert.equal(firstFresh.status, 'watching');
  assert.equal(secondFresh.status, 'paused');
  assert.equal(firstFresh.files.some(file => file.source === 'figma-auto'), false);
  assert.equal(secondFresh.files.some(file => file.source === 'figma-auto'), false);
  assert.equal(
    getProvenanceNodes(firstFresh, NODE_TYPES.FILE)
      .some(node => node.name === 'Stale Activation Asset.png'),
    false
  );
  assert.deepEqual(
    fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [],
    cacheEntriesBefore
  );
});

test('a Figma scan for a replaced link cannot ingest old assets or establish the new link baseline', async () => {
  const project = await createLinkedFigmaProject('Replace Figma Link During Scan');
  const staleAsset = {
    url: 'https://cdn.figma.example/stale-link.png',
    nodeId: 'node-stale-link',
    imageRef: 'img-stale-link',
    name: 'Stale Link Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  };
  const scopeEntry = (fileKey, pageId) => ({
    fileKey,
    primaryKey: fileKey,
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: pageId,
    lockedPageName: `Page ${pageId}`,
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  });
  nextFigmaScanResult = figmaScanResult([staleAsset], [scopeEntry('FIG22', '1:1')]);
  figmaScanDelayMs = 80;
  const invocationsBefore = figmaScanInvocationCount;
  const staleScan = callIpc('figma:scan-project', project.id);
  await waitForCondition(
    () => figmaScanInvocationCount > invocationsBefore,
    'the old-link Figma scan should start'
  );

  storedFigmaToken = null;
  const replacement = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG33/Second-Cloud?page-id=2%3A2',
    scopeMode: 'current-page',
  });
  assert.equal(replacement.success, true);
  await staleScan;

  let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG33');
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === staleAsset.imageRef), false);
  assert.equal(fresh.figmaAssetBaselineEstablishedAt, undefined);
  // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
  // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
  assert.equal(fresh.figmaAssetBaselinePendingAt, undefined);

  figmaScanDelayMs = 0;
  storedFigmaToken = 'test-token';
  const replacementAsset = { ...staleAsset, nodeId: 'node-new-link', imageRef: 'img-new-link', figmaFileKey: 'FIG33', figmaPageId: '2:2' };
  nextFigmaScanResult = figmaScanResult([replacementAsset], [scopeEntry('FIG33', '2:2')]);
  setFigmaDownloadResponse('replacement first asset');
  const replacementScan = await callIpc('figma:scan-project', project.id);
  assert.equal(replacementScan.success, true);

  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.find(file => file.figmaAssetIdentity === replacementAsset.imageRef).assetOrigin, 'existing');
  assert.equal(Number.isSafeInteger(fresh.figmaAssetBaselineEstablishedAt), true);
  assert.equal(fresh.figmaAssetBaselinePendingAt, undefined);
});

test('a Figma scan for a removed link cannot ingest the old assets or establish a baseline', async () => {
  const project = await createLinkedFigmaProject('Remove Figma Link During Scan');
  const staleAsset = {
    url: 'https://cdn.figma.example/removed-link.png',
    nodeId: 'node-removed-link',
    imageRef: 'img-removed-link',
    name: 'Removed Link Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  };
  nextFigmaScanResult = figmaScanResult([staleAsset], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  figmaScanDelayMs = 80;
  const invocationsBefore = figmaScanInvocationCount;
  const staleScan = callIpc('figma:scan-project', project.id);
  await waitForCondition(
    () => figmaScanInvocationCount > invocationsBefore,
    'the removed-link Figma scan should start'
  );

  storedFigmaToken = null;
  const removed = await callIpc('projects:set-figma-link', project.id, { action: 'remove' });
  assert.equal(removed.success, true);
  await staleScan;

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(fresh.figmaTrackedFiles, []);
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === staleAsset.imageRef), false);
  assert.equal(fresh.figmaAssetBaselineEstablishedAt, undefined);
  // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
  // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
  assert.equal(fresh.figmaAssetBaselinePendingAt, undefined);
});

test('a scan that completes during replacement preflight is fenced from the old link', async () => {
  const project = await createLinkedFigmaProject('Figma Scan During Link Preflight');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/preflight-window-old-link.png',
    nodeId: 'node-preflight-window-old',
    imageRef: 'img-preflight-window-old',
    name: 'Preflight Window Old Link',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  figmaScanDelayMs = 80;
  const scanInvocationsBefore = figmaScanInvocationCount;
  const oldLinkScan = callIpc('figma:scan-project', project.id);
  await waitForCondition(
    () => figmaScanInvocationCount > scanInvocationsBefore,
    'the old-link scan should be in flight before replacement preflight'
  );

  let releasePreflight;
  nextFigmaLinkValidation = async () => new Promise(resolve => {
    releasePreflight = resolve;
  });
  const replacementPromise = callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG33/Second-Cloud?page-id=2%3A2',
    scopeMode: 'current-page',
  });
  await waitForCondition(
    () => typeof releasePreflight === 'function',
    'the replacement preflight should start'
  );
  await oldLinkScan;
  figmaScanDelayMs = 0;
  assert.equal(figmaScanInvocationCount, scanInvocationsBefore + 1);
  let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG22');
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === 'img-preflight-window-old'), false);
  assert.equal(fresh.figmaAssetBaselineEstablishedAt, undefined);
  // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
  // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
  assert.equal(fresh.figmaAssetBaselinePendingAt, undefined);

  const newLinkAsset = {
    url: 'https://cdn.figma.example/new-link-first-asset.png',
    nodeId: 'node-new-link-first',
    imageRef: 'img-new-link-first',
    name: 'New Link First Asset',
    format: 'png',
    figmaFileKey: 'FIG33',
    figmaFileName: 'Second Cloud',
    figmaPageId: '2:2',
    figmaPageName: 'Second Page',
  };
  nextFigmaScanResult = figmaScanResult([newLinkAsset], [{
    fileKey: 'FIG33',
    primaryKey: 'FIG33',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '2:2',
    lockedPageName: 'Second Page',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  setFigmaDownloadResponse('new link first asset');
  releasePreflight({ valid: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '2:2',
    lockedPageName: 'Second Page',
  } });
  const replacement = await replacementPromise;
  assert.equal(replacement.success, true);

  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG33');
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === 'img-preflight-window-old'), false);
  // PR-4 fix round 3: the import writes its rows before its tail stamps the
  // baseline (a later turn), so wait for both: the row and the baseline.
  const scanned = await waitForProject(
    project.id,
    item => item.files.some(file => file.figmaAssetIdentity === newLinkAsset.imageRef) &&
      Number.isSafeInteger(item.figmaAssetBaselineEstablishedAt),
    'the post-commit scan should use the replacement link'
  );
  fresh = scanned;
  assert.equal(fresh.files.find(file => file.figmaAssetIdentity === newLinkAsset.imageRef).assetOrigin, 'existing');
  assert.equal(Number.isSafeInteger(fresh.figmaAssetBaselineEstablishedAt), true);
});

test('a scan skipped during failed link preflight can retry the existing link', async () => {
  const project = await createLinkedFigmaProject('Figma Retry After Failed Link Preflight');
  let releasePreflight;
  nextFigmaLinkValidation = async () => new Promise(resolve => {
    releasePreflight = resolve;
  });
  const replacementPromise = callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG33/Second-Cloud?page-id=2%3A2',
    scopeMode: 'current-page',
  });
  await waitForCondition(
    () => typeof releasePreflight === 'function',
    'the replacement preflight should start'
  );

  const existingLinkAsset = {
    url: 'https://cdn.figma.example/existing-link-retry.png',
    nodeId: 'node-existing-link-retry',
    imageRef: 'img-existing-link-retry',
    name: 'Existing Link Retry',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  };
  nextFigmaScanResult = figmaScanResult([existingLinkAsset], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  const scanInvocationsBefore = figmaScanInvocationCount;
  const pendingScan = await callIpc('figma:scan-project', project.id);
  assert.equal(pendingScan.success, true);
  assert.equal(figmaScanInvocationCount, scanInvocationsBefore);

  releasePreflight({ valid: false, reason: 'invalid-token' });
  assert.deepEqual(await replacementPromise, {
    success: false,
    error: 'figma_invalid_token',
  });
  let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG22');
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === existingLinkAsset.imageRef), false);

  setFigmaDownloadResponse('existing link retry');
  const retry = await callIpc('figma:scan-project', project.id);
  assert.equal(retry.success, true);
  assert.equal(figmaScanInvocationCount, scanInvocationsBefore + 1);
  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG22');
  assert.equal(fresh.files.find(file => file.figmaAssetIdentity === existingLinkAsset.imageRef).assetOrigin, 'existing');
  assert.equal(Number.isSafeInteger(fresh.figmaAssetBaselineEstablishedAt), true);
});

test('pre-package Figma recovery blocks during link preflight and retries after commit', async () => {
  const project = await createLinkedFigmaProject('Pre-package Scan During Figma Link Preflight');
  let releasePreflight;
  nextFigmaLinkValidation = async () => new Promise(resolve => {
    releasePreflight = resolve;
  });
  const replacementPromise = callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG33/Second-Cloud?page-id=2%3A2',
    scopeMode: 'current-page',
  });
  await waitForCondition(
    () => typeof releasePreflight === 'function',
    'the replacement preflight should start'
  );

  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/pre-package-pending-link.png',
    nodeId: 'node-pre-package-pending-link',
    imageRef: 'img-pre-package-pending-link',
    name: 'Pre Package Pending Link',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  const scanInvocationsBefore = figmaScanInvocationCount;
  const blockedScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(blockedScan.error, /could not securely retrieve all Figma assets/i);
  assert.equal(figmaScanInvocationCount, scanInvocationsBefore);
  let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG22');
  assert.equal(fresh.files.some(file => file.figmaAssetIdentity === 'img-pre-package-pending-link'), false);

  const replacementAsset = {
    url: 'https://cdn.figma.example/pre-package-new-link-retry.png',
    nodeId: 'node-pre-package-new-link-retry',
    imageRef: 'img-pre-package-new-link-retry',
    name: 'Pre Package New Link Retry',
    format: 'png',
    figmaFileKey: 'FIG33',
    figmaFileName: 'Second Cloud',
    figmaPageId: '2:2',
    figmaPageName: 'Second Page',
  };
  nextFigmaScanResult = figmaScanResult([replacementAsset], [{
    fileKey: 'FIG33',
    primaryKey: 'FIG33',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '2:2',
    lockedPageName: 'Second Page',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  setFigmaDownloadResponse('pre-package new link retry');
  releasePreflight({ valid: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '2:2',
    lockedPageName: 'Second Page',
  } });
  const replacement = await replacementPromise;
  assert.equal(replacement.success, true);

  const replacementScan = await waitForProject(
    project.id,
    item => item.files.some(file => file.figmaAssetIdentity === replacementAsset.imageRef),
    'the post-commit scan should use the replacement link before package recovery'
  );
  assert.equal(replacementScan.files.find(file => file.figmaAssetIdentity === replacementAsset.imageRef).assetOrigin, 'existing');
  const retryScan = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(retryScan.error, undefined);
  assert.equal(figmaScanInvocationCount, scanInvocationsBefore + 2);
  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG33');
  assert.equal(fresh.files.find(file => file.figmaAssetIdentity === replacementAsset.imageRef).assetOrigin, 'existing');
  assert.equal(Number.isSafeInteger(fresh.figmaAssetBaselineEstablishedAt), true);
});

test('delete-all during an in-flight Figma download removes the late cache write', async () => {
  const project = await createLinkedFigmaProject('Delete all in-flight Figma cache');
  establishEmptyFigmaBaseline(project.id);
  const downloadGate = setGatedFigmaDownloadResponse('late delete-all figma cache');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/delete-all-late.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-delete-all-late',
    imageRef: 'img-delete-all-late',
    name: 'Late Delete All Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const scanPromise = callIpc('figma:scan-project', project.id);
  await downloadGate.started;
  await callIpc('projects:delete-all');
  downloadGate.release();
  await scanPromise;

  await waitForPathMissing(
    projectCacheDir('figma-assets', project.id),
    'late delete-all Figma cache should be removed after the scan settles'
  );
  assert.deepEqual(await callIpc('projects:get-all'), []);
});

test('deleting a project during pre-package Figma recovery removes the late cache write', async () => {
  const project = await createLinkedFigmaProject('Delete pre-package Figma cache');
  establishEmptyFigmaBaseline(project.id);
  const downloadGate = setGatedFigmaDownloadResponse('late pre-package figma cache');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/pre-package-late.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-pre-package-late',
    imageRef: 'img-pre-package-late',
    name: 'Late Pre Package Asset',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const scanPromise = callIpc('projects:pre-package-scan', project.id);
  await downloadGate.started;
  await callIpc('projects:delete', project.id);
  downloadGate.release();
  await scanPromise;

  await waitForPathMissing(
    projectCacheDir('figma-assets', project.id),
    'late pre-package Figma cache should be removed after the deleted project scan settles'
  );
  assert.equal((await callIpc('projects:get-all')).some(item => item.id === project.id), false);
});

test('delete-all removes valid Crate project caches but skips cleanup when project state is corrupt', async () => {
  const firstProject = await callIpc('projects:create', 'Delete all cache one');
  const secondProject = await callIpc('projects:create', 'Delete all cache two');
  for (const category of ['figma-assets', 'presentation-assets']) {
    seedProjectCache(category, firstProject.id);
    seedProjectCache(category, secondProject.id);
  }

  await callIpc('projects:delete-all');
  for (const category of ['figma-assets', 'presentation-assets']) {
    await waitForPathMissing(projectCacheDir(category, firstProject.id));
    await waitForPathMissing(projectCacheDir(category, secondProject.id));
  }
  await drainProjectCacheCleanupQueue();

  const corruptStateCacheId = '00000000-0000-4000-8000-000000777777';
  const corruptStateCache = seedProjectCache('figma-assets', corruptStateCacheId);
  fakeStoreInstance.data.projects = { invalid: true };
  await callIpc('projects:delete-all');
  assert.equal(fs.existsSync(corruptStateCache), true);

  await callIpc('projects:delete-all');
  await waitForPathMissing(corruptStateCache, 'a later valid orphan sweep should remove the retained cache');
});

test('projects:create keeps only a minimal per-project Figma locator', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const url = 'https://www.figma.com/file/ABC123/My-File?page-id=1%3A1';
  const project = await callIpc(
    'projects:create',
    'Phase2-create-with-url',
    'branding',
    'current-page',
    url
  );

  assert.ok(project && project.id, 'project should be created');
  assert.ok(Array.isArray(project.figmaTrackedFiles), 'figmaTrackedFiles should be an array');
  assert.equal(project.figmaTrackedFiles.length, 1);
  assert.equal(project.figmaTrackedFiles[0].key, 'ABC123');
  assert.equal(project.figmaTrackedFiles[0].url, undefined);
  assert.equal(project.figmaTrackedFiles[0].requestedPageId, '1:1');
  assert.equal(project.figmaTrackedFiles[0].requestedNodeId, null);
  assert.equal(project.figmaScopeMode, 'current-page');
  assert.equal(project.provenance.schemaVersion, PROVENANCE_SCHEMA_VERSION);
  assert.deepEqual(project.provenance.observations, []);

  // Snapshot is built on startWatching — confirm the tracked file shows up there too.
  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.ok(fresh.figmaSession, 'figmaSession should be populated');
  assert.equal(fresh.provenance.schemaVersion, PROVENANCE_SCHEMA_VERSION);
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].key, 'ABC123');
  assert.equal(fresh.figmaSession.trackedFiles[0].url, undefined);
  assert.equal(fresh.figmaSession.trackedFiles[0].requestedPageId, '1:1');
  assert.equal(JSON.stringify(fresh).includes(url), false);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
});

test('projects:create without a Figma URL leaves figmaTrackedFiles empty', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const project = await callIpc(
    'projects:create',
    'Phase2-create-without-url',
    'branding',
    'current-page',
    null
  );

  assert.ok(project && project.id, 'project should be created');
  assert.deepEqual(project.figmaTrackedFiles, []);

  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles.length, 0);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
});

test('projects:create rejects an invalid Figma URL', async () => {
  const result = await callIpc(
    'projects:create',
    'Phase2-create-invalid-url',
    'branding',
    'current-page',
    'not-a-figma-url'
  );

  assert.deepEqual(result, { error: 'invalid_figma_url' });

  // Project must NOT have been created.
  const projects = await callIpc('projects:get-all');
  assert.ok(!projects.some(p => p.name === 'Phase2-create-invalid-url'));
});

for (const [reason, expectedError] of [
  ['not-connected', 'figma_not_connected'],
  ['invalid-token', 'figma_invalid_token'],
  ['access-denied', 'figma_file_unavailable'],
  ['file-not-found', 'figma_file_unavailable'],
  ['rate-limited', 'figma_rate_limited'],
  // PR-5: slowness has its own honest message, for our own timeouts and for
  // Figma's "busy, try again" answer (fix round 1, Neon low 7).
  ['timeout', 'figma_slow_response'],
  ['figma-busy', 'figma_slow_response'],
]) {
  test(`projects:create rejects Figma preflight ${reason} without persisting a project`, async () => {
    nextFigmaLinkValidation = { valid: false, reason };
    const before = await callIpc('projects:get-all');
    const result = await callIpc(
      'projects:create',
      `Figma preflight ${reason}`,
      'branding',
      'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
    );

    assert.deepEqual(result, { error: expectedError });
    assert.deepEqual(await callIpc('projects:get-all'), before);
  });
}

test('projects:create aborts a slow Figma preflight before returning and can retry without overlap', async () => {
  let activeValidations = 0;
  let maxActiveValidations = 0;
  let abortCount = 0;
  nextFigmaLinkValidation = (_fileKey, _scopeEntry, options) => new Promise(resolve => {
    activeValidations += 1;
    maxActiveValidations = Math.max(maxActiveValidations, activeValidations);
    options.signal.addEventListener('abort', () => {
      abortCount += 1;
      activeValidations -= 1;
      resolve({ valid: false, reason: 'timeout' });
    }, { once: true });
  });
  const before = await callIpc('projects:get-all');
  const previousSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay, ...args) => originalSetTimeout(
    callback,
    // The app sets this timer to the time left, which can already be under 45,000.
    delay > 44_000 && delay <= 45_000 ? 5 : delay,
    ...args
  );
  try {
    const result = await callIpc(
      'projects:create',
      'Figma stalled preflight',
      'branding',
      'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
    );
    assert.deepEqual(result, { error: 'figma_slow_response' });
    assert.deepEqual(await callIpc('projects:get-all'), before);
    await waitForCondition(() => abortCount === 1 && activeValidations === 0, 'timed-out preflight should abort and settle');

    nextFigmaLinkValidation = { valid: true, scope: {
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Retry Page',
      statusReason: null,
    } };
    const retried = await callIpc(
      'projects:create',
      'Figma stalled preflight retry',
      'branding',
      'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
    );
    assert.ok(retried && retried.id);
    assert.equal(maxActiveValidations, 1);
    assert.equal((await callIpc('projects:get-all')).length, 1);
    assert.equal(abortCount, 1);
    assert.equal(activeValidations, 0);
    assert.equal(JSON.stringify(await callIpc('projects:get-all')).includes('Late Page'), false);
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    assert.equal((await callIpc('projects:get-all')).length, 1);
    assert.notDeepEqual(await callIpc('projects:get-all'), before);
    assert.equal(figmaLinkValidationCalls.length, 2);
  } finally {
    global.setTimeout = previousSetTimeout;
  }
});

test('projects:create can retry cleanly after a transient Figma preflight failure', async () => {
  nextFigmaLinkValidation = { valid: false, reason: 'timeout' };
  const failed = await callIpc(
    'projects:create',
    'Figma transient retry',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  assert.deepEqual(failed, { error: 'figma_slow_response' });
  assert.equal((await callIpc('projects:get-all')).length, 0);

  nextFigmaLinkValidation = { valid: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Verified Page',
    statusReason: null,
  } };
  const created = await callIpc(
    'projects:create',
    'Figma transient retry',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  assert.ok(created && created.id);
  assert.equal((await callIpc('projects:get-all')).length, 1);
});

test('Figma preflight settles on caller abort when fetch ignores AbortSignal and retries without overlap', async () => {
  const project = await callIpc('projects:create', 'Figma ignored abort preflight');
  storedFigmaToken = 'test-token';
  useRealFigmaLinkValidation = true;

  let fetchCalls = 0;
  let activeFetches = 0;
  let maxActiveFetches = 0;
  let startedResolve;
  let releaseFirstFetch;
  const firstFetchStarted = new Promise(resolve => { startedResolve = resolve; });
  const firstFetchReleased = new Promise(resolve => { releaseFirstFetch = resolve; });
  fetchHandler = async () => {
    fetchCalls += 1;
    activeFetches += 1;
    maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
    if (fetchCalls === 1) {
      startedResolve();
      await firstFetchReleased;
    }
    activeFetches -= 1;
    return figmaApiResponse(200, {
      document: {
        id: '0:0',
        type: 'DOCUMENT',
        children: [{ id: '1:1', type: 'CANVAS', name: 'Verified Page', children: [] }],
      },
    });
  };

  const previousSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay, ...args) => originalSetTimeout(
    callback,
    // The app sets this timer to the time left, which can already be under 45,000.
    delay > 44_000 && delay <= 45_000 ? 5 : delay,
    ...args
  );
  const linkRequest = {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1',
    scopeMode: 'current-page',
  };

  try {
    const firstValidation = callIpc('projects:set-figma-link', project.id, linkRequest);
    await firstFetchStarted;

    assert.deepEqual(await firstValidation, { success: false, error: 'figma_slow_response' });
    const immediateRetry = await callIpc('projects:set-figma-link', project.id, linkRequest);
    assert.deepEqual(immediateRetry, { success: false, error: 'figma_verification_failed' });
    assert.equal(fetchCalls, 1, 'identical retry must wait for the ignored-abort fetch to settle');
    assert.equal(activeFetches, 1, 'the first ignored-abort fetch must still be outstanding');
    assert.equal(maxActiveFetches, 1, 'identical validations must never overlap');

    releaseFirstFetch();
    await new Promise(resolve => originalSetTimeout(resolve, 0));
    assert.equal(activeFetches, 0, 'ignored-abort fetch must be released before the clean retry');

    const retry = await callIpc('projects:set-figma-link', project.id, linkRequest);
    assert.equal(retry.success, true);
    assert.equal(fetchCalls, 2);
    assert.equal(maxActiveFetches, 1, 'identical validations must never overlap');
  } finally {
    global.setTimeout = previousSetTimeout;
  }
});

test('projects:create contains an unexpected Figma preflight rejection without persisting', async () => {
  nextFigmaLinkValidation = async () => {
    throw new Error('SHOULD_NOT_APPEAR_PRIVATE_PREFLIGHT_DETAIL');
  };
  const before = await callIpc('projects:get-all');
  const result = await callIpc(
    'projects:create',
    'Figma rejected preflight',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );

  assert.deepEqual(result, { error: 'figma_verification_failed' });
  assert.deepEqual(await callIpc('projects:get-all'), before);
  assert.equal(JSON.stringify(result).includes('SHOULD_NOT_APPEAR_PRIVATE_PREFLIGHT_DETAIL'), false);
});

test('projects:create accepts a verified fallback key without widening Current Page scope', async () => {
  nextFigmaLinkValidation = [
    { valid: false, reason: 'file-not-found' },
    {
      valid: true,
      scope: {
        scopeMode: 'current-page',
        lockStatus: 'locked',
        lockedPageId: '2:1',
        lockedPageName: 'Verified Page',
        statusReason: null,
      },
    },
  ];
  const project = await callIpc(
    'projects:create',
    'Figma verified fallback',
    'branding',
    'current-page',
    'https://www.figma.com/proto/PrototypeKey/Preview?node-id=2-1&file-key=CanonicalKey'
  );

  assert.ok(project && project.id);
  assert.deepEqual(figmaLinkValidationCalls.map(call => call.fileKey), ['CanonicalKey', 'PrototypeKey']);
  assert.deepEqual(figmaLinkValidationCalls.map(call => call.scopeEntry.scopeMode), ['current-page', 'current-page']);
});

test('projects:create stops candidate validation on the first Figma rate limit', async () => {
  nextFigmaLinkValidation = [
    { valid: false, reason: 'rate-limited', retryAfterMs: 30_000 },
    { valid: true, scope: { scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '2:1' } },
  ];
  const result = await callIpc(
    'projects:create',
    'Figma rate-limited candidates',
    'branding',
    'current-page',
    'https://www.figma.com/proto/PrototypeKey/Preview?node-id=2-1&file-key=CanonicalKey'
  );

  assert.deepEqual(result, { error: 'figma_rate_limited' });
  assert.deepEqual(figmaLinkValidationCalls.map(call => call.fileKey), ['CanonicalKey']);
  assert.equal((await callIpc('projects:get-all')).length, 0);
});

test('starting or resuming a project atomically pauses the previous watcher and preserves both projects', async () => {
  const first = await callIpc(
    'projects:create',
    'Single Watch First',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  const firstStored = fakeStoreInstance.data.projects.find(project => project.id === first.id);
  firstStored.files = [{ id: 'first-file', path: '/synthetic/first.ai', name: 'first.ai', ext: '.ai' }];
  firstStored.pendingFiles = [{ id: 'first-pending', path: '/synthetic/review.ai', name: 'review.ai', ext: '.ai' }];

  const second = await callIpc('projects:create', 'Single Watch Second');
  let projects = await callIpc('projects:get-all');
  let firstFresh = projects.find(project => project.id === first.id);
  let secondFresh = projects.find(project => project.id === second.id);

  assert.equal(projects.filter(project => project.status === 'watching').length, 1);
  assert.equal(firstFresh.status, 'paused');
  assert.equal(secondFresh.status, 'watching');
  assert.deepEqual(firstFresh.files.map(file => file.id), ['first-file']);
  assert.deepEqual(firstFresh.pendingFiles.map(file => file.id), ['first-pending']);
  assert.equal(firstFresh.figmaTrackedFiles[0].key, 'FIG22');

  secondFresh.files = [{ id: 'second-file', path: '/synthetic/second.ai', name: 'second.ai', ext: '.ai' }];
  await callIpc('projects:start-watching', first.id);
  projects = await callIpc('projects:get-all');
  firstFresh = projects.find(project => project.id === first.id);
  secondFresh = projects.find(project => project.id === second.id);

  assert.equal(projects.filter(project => project.status === 'watching').length, 1);
  assert.equal(firstFresh.status, 'watching');
  assert.equal(secondFresh.status, 'paused');
  assert.deepEqual(secondFresh.files.map(file => file.id), ['second-file']);
  assert.equal(firstFresh.figmaTrackedFiles[0].key, 'FIG22');
});

test('projects:set-figma-link preserves the link when replacement URL is empty', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const project = await callIpc(
    'projects:create',
    'Phase2-clear-link',
    'branding',
    'current-page',
    'https://www.figma.com/file/CLEARME/My-File?page-id=1%3A1'
  );
  assert.equal(project.figmaTrackedFiles.length, 1);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);

  const preserved = await callIpc('projects:set-figma-link', project.id, {
    action: 'preserve',
    url: '',
    scopeMode: 'entire-file'
  });
  assert.equal(preserved.success, true);

  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'CLEARME');
  assert.equal(fresh.figmaTrackedFiles[0].url, undefined);
  assert.equal(fresh.figmaScopeMode, 'entire-file');
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'entire-file');
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
});

test('projects:set-figma-link rejects a failed preflight without replacing project state', async () => {
  const project = await callIpc('projects:create', 'Figma edit preflight');
  const before = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  nextFigmaLinkValidation = { valid: false, reason: 'invalid-token' };

  const result = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1',
    scopeMode: 'current-page',
  });

  assert.deepEqual(result, { success: false, error: 'figma_invalid_token' });
  const after = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(after.figmaTrackedFiles, before.figmaTrackedFiles);
  assert.deepEqual(after.figmaSession, before.figmaSession);
});

test('a delayed Figma replacement preflight cannot restore a link after a later removal', async () => {
  const project = await createLinkedFigmaProject('Figma Stale Replace After Remove');
  storedFigmaToken = null;
  let releasePreflight;
  nextFigmaLinkValidation = async () => {
    const result = await new Promise(resolve => { releasePreflight = resolve; });
    return result;
  };

  const staleReplacement = callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/OLDLINK/Old-File?page-id=1%3A1',
    scopeMode: 'current-page',
  });
  await waitForCondition(
    () => typeof releasePreflight === 'function',
    'the older link preflight should start'
  );

  const removed = await callIpc('projects:set-figma-link', project.id, { action: 'remove' });
  assert.equal(removed.success, true);
  releasePreflight({ valid: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Old Page',
  } });
  assert.deepEqual(await staleReplacement, { success: false, error: 'figma_link_update_superseded' });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(fresh.figmaTrackedFiles, []);
  assert.equal(fresh.figmaSession.trackedFiles.length, 0);
});

test('a delayed Figma replacement preflight cannot overwrite a later replacement', async () => {
  const project = await createLinkedFigmaProject('Figma Stale Replace After Replace');
  storedFigmaToken = null;
  let validationCalls = 0;
  let releaseFirstPreflight;
  let firstPreflightResolve;
  const firstPreflightStarted = new Promise(resolve => { firstPreflightResolve = resolve; });
  nextFigmaLinkValidation = async (fileKey, scopeEntry) => {
    validationCalls += 1;
    if (validationCalls === 1) {
      firstPreflightResolve();
      return await new Promise(resolve => { releaseFirstPreflight = resolve; });
    }
    return { valid: true, scope: {
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: scopeEntry.requestedPageId,
      lockedPageName: 'New Page',
    } };
  };

  const staleReplacement = callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/OLDLINK/Old-File?page-id=1%3A1',
    scopeMode: 'current-page',
  });
  await firstPreflightStarted;
  const latestReplacement = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/NEWLINK/New-File?page-id=3%3A3',
    scopeMode: 'current-page',
  });
  assert.equal(latestReplacement.success, true);
  releaseFirstPreflight({ valid: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Old Page',
  } });
  assert.deepEqual(await staleReplacement, { success: false, error: 'figma_link_update_superseded' });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'NEWLINK');
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, '3:3');
  assert.equal(fresh.figmaSession.trackedFiles[0].key, 'NEWLINK');
});

test('projects:set-figma-link removes the link only through an explicit action', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const project = await callIpc(
    'projects:create',
    'Phase2-remove-link',
    'branding',
    'current-page',
    'https://www.figma.com/file/REMOVEME/My-File?page-id=1%3A1'
  );

  const removed = await callIpc('projects:set-figma-link', project.id, {
    action: 'remove',
    scopeMode: 'current-page'
  });
  assert.equal(removed.success, true);

  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.deepEqual(fresh.figmaTrackedFiles, []);
  assert.equal(fresh.figmaSession.trackedFiles.length, 0);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
});

test('projects:set-figma-link rebuilds figmaSession from the new url', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const project = await callIpc(
    'projects:create',
    'Phase2-rebuild-session',
    'branding',
    'current-page',
    null
  );
  assert.equal(project.figmaTrackedFiles.length, 0);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);

  storedFigmaToken = 'test-token';
  const newUrl = 'https://www.figma.com/file/REBUILD9/Rebuilt-File?page-id=2%3A2';
  const result = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: newUrl,
    scopeMode: 'current-page'
  });
  assert.equal(result.success, true);

  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'REBUILD9');
  assert.equal(fresh.figmaTrackedFiles[0].url, undefined);
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, '2:2');
  assert.equal(fresh.figmaScopeMode, 'current-page');
  assert.ok(fresh.figmaSession, 'figmaSession should exist');
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].key, 'REBUILD9');
  assert.equal(fresh.figmaSession.trackedFiles[0].url, undefined);
  // Phase 1 page-lock behavior must still be applied to the per-project URL.
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageId, '2:2');
  await waitForActiveFigmaPollerCount(activePollersBefore + 1);
});

test('legacy persisted Figma URLs migrate without reconnecting or losing page scope', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy Figma URL Migration',
    'branding',
    'current-page',
    null
  );
  const legacyUrl = 'https://www.figma.com/design/LEGACY22/Private-Project?page-id=7%3A9';
  const retryAt = Date.now() + 60_000;
  const legacy = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  legacy.figmaTrackedFiles = [{ key: 'LEGACY22', url: legacyUrl }];
  legacy.figmaSession = {
    scopeMode: 'current-page',
    startedAt: legacy.watchStartedAt,
    teamIds: ['LEGACY_PRIVATE_TEAM'],
    rateLimitRetryAt: retryAt,
    trackedFiles: [{
      key: 'LEGACY22',
      url: legacyUrl,
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '7:9',
      lockedPageName: 'Private Page',
    }],
    warnings: [],
  };

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'LEGACY22');
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, '7:9');
  assert.equal(fresh.figmaTrackedFiles[0].url, undefined);
  assert.equal(fresh.figmaSession.trackedFiles[0].requestedPageId, '7:9');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageId, '7:9');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageName, 'Private Page');
  assert.equal(fresh.figmaSession.trackedFiles[0].url, undefined);
  assert.deepEqual(fresh.figmaSession.teamIds, []);
  assert.equal(fresh.figmaSession.rateLimitRetryAt, retryAt);
  assert.equal(JSON.stringify(fresh).includes(legacyUrl), false);
  assert.equal(JSON.stringify(fresh).includes('LEGACY_PRIVATE_TEAM'), false);
});

test('legacy session-only locator migration preserves the connection and valid URL scope', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy Session-Only Figma Migration',
    'branding',
    'current-page',
    null
  );
  const legacyUrl = 'https://www.figma.com/design/SESSION44/Private-Project?page-id=8%3A4';
  const legacy = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  legacy.figmaTrackedFiles = [];
  legacy.figmaSession = {
    scopeMode: 'current-page',
    startedAt: legacy.watchStartedAt,
    teamIds: [],
    rateLimitRetryAt: Date.now() + (365 * 24 * 60 * 60 * 1000),
    trackedFiles: [{
      key: 'SESSION44',
      url: legacyUrl,
      requestedPageId: '   ',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '8:4',
      lockedPageName: 'Private Page',
    }],
    warnings: [],
  };

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'SESSION44');
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, '8:4');
  assert.equal(fresh.figmaSession.trackedFiles[0].requestedPageId, '8:4');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageName, 'Private Page');
  assert.equal(fresh.figmaSession.rateLimitRetryAt, undefined);
  assert.equal(JSON.stringify(fresh).includes(legacyUrl), false);
});

test('legacy migration keeps page and node scope as one atomic locator tuple', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy Atomic Figma Scope Migration',
    'branding',
    'current-page',
    null
  );
  const legacy = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  legacy.figmaTrackedFiles = [{ key: 'ATOMIC44', requestedNodeId: '2:1' }];
  legacy.figmaSession = {
    scopeMode: 'current-page',
    startedAt: legacy.watchStartedAt,
    teamIds: [],
    trackedFiles: [{
      key: 'ATOMIC44',
      requestedPageId: '7:9',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '7:9',
      lockedPageName: 'Stale Legacy Page',
    }],
    warnings: [],
  };

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, null);
  assert.equal(fresh.figmaTrackedFiles[0].requestedNodeId, '2:1');
  assert.equal(fresh.figmaSession.trackedFiles[0].requestedPageId, null);
  assert.equal(fresh.figmaSession.trackedFiles[0].requestedNodeId, '2:1');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'pending');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageId, null);
  assert.equal(JSON.stringify(fresh).includes('Stale Legacy Page'), false);
});

test('legacy migration rebuilds unmatched Current Page Only session entries fail closed', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy Unmatched Session Migration',
    'branding',
    'current-page',
    null
  );
  const legacy = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  legacy.figmaTrackedFiles = [{ key: 'SAFELOCATOR' }];
  legacy.figmaSession = {
    scopeMode: 'current-page',
    startedAt: legacy.watchStartedAt,
    teamIds: [],
    trackedFiles: [{
      key: 'DIFFERENTKEY',
      scopeMode: 'entire-file',
      lockStatus: 'entire-file',
    }],
    warnings: [],
  };

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].key, 'SAFELOCATOR');
  assert.equal(fresh.figmaSession.trackedFiles[0].scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'unresolved');
  assert.equal(fresh.figmaSession.trackedFiles[0].statusReason, 'figma-current-page-no-page-or-node-param');
  assert.match(fresh.figmaSession.trackedFiles[0].warning, /No Figma assets will be captured/i);
  assert.equal(JSON.stringify(fresh).includes('DIFFERENTKEY'), false);
});

test('legacy migration drops malformed keys and untrusted scope identifiers', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy Malformed Locator Migration',
    'branding',
    'current-page',
    null
  );
  const legacy = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const opaqueValue = 'OPAQUE_LEGACY_SCOPE_VALUE';
  const privatePath = '/uSeRs/synthetic/Private\r\nProject/file.fig';
  legacy.figmaTrackedFiles = [
    `https://attacker.example/${opaqueValue}`,
    { key: `Authorization:Bearer-${opaqueValue}` },
    { key: 'VALIDLOCATOR', requestedPageId: `https://attacker.example/?token=${opaqueValue}` },
  ];
  legacy.figmaSession = {
    scopeMode: 'current-page',
    startedAt: legacy.watchStartedAt,
    teamIds: [],
    sessionWarnings: [
      `Authorization: Bearer ${opaqueValue}`,
      `Could not read ${privatePath} while scanning project.`,
    ],
    trackedFiles: [{
      key: 'VALIDLOCATOR',
      requestedPageId: `Bearer ${opaqueValue}`,
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: `https://attacker.example/${opaqueValue}`,
    }],
    warnings: [],
  };

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'VALIDLOCATOR');
  assert.equal(fresh.figmaTrackedFiles[0].requestedPageId, null);
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'unresolved');
  assert.deepEqual(fresh.figmaSession.sessionWarnings, [
    '[redacted-credential]',
    'Could not read [redacted-path]',
  ]);
  assert.equal(JSON.stringify(fresh).includes(opaqueValue), false);
  assert.equal(JSON.stringify(fresh).includes('attacker.example'), false);
  assert.equal(JSON.stringify(fresh).includes(privatePath), false);
  assert.equal(JSON.stringify(fresh).includes('Project/file.fig'), false);

  const persistedProjectsWrite = [...fakeStoreSetHistory]
    .reverse()
    .find(entry => entry.key === 'projects');
  assert.ok(persistedProjectsWrite, 'migration should persist the sanitized projects payload');
  const persistedProject = JSON.parse(JSON.stringify(persistedProjectsWrite.value))
    .find(item => item.id === project.id);
  assert.ok(persistedProject);
  assert.deepEqual(persistedProject.figmaSession.sessionWarnings, [
    '[redacted-credential]',
    'Could not read [redacted-path]',
  ]);
  assert.equal(JSON.stringify(persistedProject).includes(privatePath), false);
  assert.equal(JSON.stringify(persistedProject).includes('Project/file.fig'), false);

  const migratedAgain = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(migratedAgain.figmaSession.sessionWarnings, [
    '[redacted-credential]',
    'Could not read [redacted-path]',
  ]);
});

test('projects:set-figma-link starts a scan for a watching project with a connected token', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const modernFileKey = 'FIG_22-Test';
  storedFigmaToken = 'test-token';
  setFigmaDownloadResponse('linked current page asset');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/current-page.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-current-page',
    imageRef: 'img-current-page',
    name: 'Current Page Asset',
    format: 'png',
    figmaFileKey: modernFileKey,
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: modernFileKey,
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);
  nextFigmaScanResult.files[0].key = modernFileKey;

  const project = await callIpc(
    'projects:create',
    'Phase2-link-while-watching-scan',
    'branding',
    'current-page',
    null
  );
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);

  const result = await callIpc('projects:set-figma-link', project.id, {
    url: 'https://www.figma.com/design/FIG_22-Test/Brand-Cloud#node-id=2-1',
    scopeMode: 'current-page'
  });
  assert.equal(result.success, true);

  const fresh = await waitForProject(project.id, item => item.files.length === 1, 'Figma asset should be staged after adding a link while watching');
  assert.deepEqual(lastFigmaScanOptions.fileKeys, [modernFileKey]);
  assert.equal(lastFigmaScanOptions.scopeEntries.length, 1);
  assert.equal(lastFigmaScanOptions.scopeEntries[0].requestedPageId, null);
  assert.equal(lastFigmaScanOptions.scopeEntries[0].requestedNodeId, '2:1');
  assert.equal(lastFigmaScanOptions.scopeEntries[0].scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageName, 'Page One');
  assert.equal(fresh.files[0].source, 'figma-auto');
  assert.equal(fresh.files[0].figmaFileKey, modernFileKey);
  assert.equal(fresh.files[0].figmaPageId, '1:1');
  assert.equal(fresh.files[0].figmaBytesDeferred, true, 'first inventory defers bytes until Package');
  assert.equal(JSON.stringify(fresh).includes('SHOULD_NOT_APPEAR_TOKEN'), false);
  await waitForActiveFigmaPollerCount(activePollersBefore + 1);
});

test('Figma link candidate fallback can lock and stage assets without widening scope', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const primaryKey = 'BadPrimaryKey';
  const fallbackKey = 'ProtoCandidateKey';
  storedFigmaToken = 'test-token';
  setFigmaDownloadResponse('fallback current page asset');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/fallback-current-page.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-current-page',
    imageRef: 'img-current-page',
    name: 'Fallback Current Page Asset',
    format: 'png',
    figmaFileKey: fallbackKey,
    figmaFileName: 'Petra Logo',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: fallbackKey,
    primaryKey,
    fileName: 'Petra Logo',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    assetFetchStatus: 'success',
  }]);
  nextFigmaScanResult.files[0].key = fallbackKey;

  const project = await callIpc(
    'projects:create',
    'Phase2-link-candidate-fallback',
    'branding',
    'current-page',
    null
  );
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);

  const result = await callIpc('projects:set-figma-link', project.id, {
    url: `https://www.figma.com/proto/${fallbackKey}/Petra-Logo?node-id=2-1&file-key=${primaryKey}`,
    scopeMode: 'current-page'
  });
  assert.equal(result.success, true);

  const fresh = await waitForProject(project.id, item => item.files.length === 1, 'Figma fallback asset should be staged');
  assert.deepEqual(lastFigmaScanOptions.fileKeys, [primaryKey, fallbackKey]);
  assert.equal(lastFigmaScanOptions.scopeEntries.length, 2);
  assert.deepEqual(lastFigmaScanOptions.scopeEntries.map(entry => entry.key), [primaryKey, fallbackKey]);
  assert.deepEqual(lastFigmaScanOptions.scopeEntries.map(entry => entry.candidateSource), ['canonical-param', 'prototype-route']);
  assert.equal(fresh.figmaSession.trackedFiles[0].key, primaryKey);
  assert.deepEqual(fresh.figmaSession.trackedFiles[0].candidateKeys, [primaryKey, fallbackKey]);
  assert.deepEqual(fresh.figmaSession.trackedFiles[0].candidateKeyDetails, [
    { key: primaryKey, source: 'canonical-param' },
    { key: fallbackKey, source: 'prototype-route' },
  ]);
  assert.equal(fresh.figmaSession.trackedFiles[0].resolvedKey, fallbackKey);
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageName, 'Page One');
  assert.equal(fresh.files[0].source, 'figma-auto');
  assert.equal(fresh.files[0].figmaFileKey, fallbackKey);
  assert.equal(fresh.files[0].figmaPageId, '1:1');
  await waitForActiveFigmaPollerCount(activePollersBefore + 1);

  nextFigmaScanResult = figmaScanResult([], [{
    fileKey: primaryKey,
    primaryKey,
    fileName: 'Petra Logo',
    scopeMode: 'current-page',
    lockStatus: 'unresolved',
    lockedPageId: null,
    lockedPageName: null,
      warning: 'Primary candidate could not be read.',
      fileFetchStatus: 'failed',
      fileFetchFailureReason: 'not-found',
      assetFetchStatus: 'not-attempted',
  }, {
    fileKey: fallbackKey,
    primaryKey,
    fileName: 'Petra Logo',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  nextFigmaScanResult.errors = ['Primary candidate metadata was unavailable.'];
  await waitForProject(project.id, item => item.assetBaseline?.status === 'decision-required', 'first-import effects should open Existing Assets choice');
  const decision = await callIpc('projects:set-existing-assets-decision', project.id, 'include');
  assert.equal(decision.success, true);
  const prePackage = await hydrateIncludedFigmaAssets(project.id);
  assert.equal(prePackage.error, undefined);
  const hydratedFresh = await projectById(project.id);

  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-fallback-package-'));
  try {
    const packageResult = await callIpc('projects:package', project.id, outputDir);
    // The result is printed so an intermittent refusal names itself.
    assert.equal(packageResult && packageResult.success, true, `package result: ${JSON.stringify(packageResult && {
      error: packageResult.error, success: packageResult.success, copiedCount: packageResult.copiedCount })}`);
    assert.equal(packageResult.copiedCount, 1);
    assert.equal(fs.existsSync(path.join(packageFolder(outputDir, 'Phase2-link-candidate-fallback'), 'PNG', hydratedFresh.files[0].name)), true);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
  assert.equal(JSON.stringify(fresh).includes('SHOULD_NOT_APPEAR_TOKEN'), false);
});

test('figma:connect starts polling for linked watching projects', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  const project = await callIpc(
    'projects:create',
    'Phase2-connect-starts-polling',
    'branding',
    'current-page',
    'https://www.figma.com/file/CONNECT9/Connect-File?page-id=3%3A3'
  );

  assert.ok(project && project.id, 'project should be created');
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);

  const connected = await callIpc('figma:connect', 'test-token');
  assert.equal(connected.success, true);
  await waitForActiveFigmaPollerCount(activePollersBefore + 1);

  const disconnected = await callIpc('figma:disconnect');
  assert.equal(disconnected.success, true);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
});

test('figma:connect keeps the working token when a replacement is invalid', async () => {
  storedFigmaToken = 'WORKING_TOKEN_VALUE';
  nextFigmaTokenVerification = { valid: false, reason: 'invalid-token' };

  const connected = await callIpc('figma:connect', 'INVALID_REPLACEMENT_VALUE');

  assert.deepEqual(connected, { success: false, error: 'invalid_token' });
  assert.equal(storedFigmaToken, 'WORKING_TOKEN_VALUE');
});

test('figma:connect keeps the working token when secure storage is unavailable', async () => {
  storedFigmaToken = 'WORKING_TOKEN_VALUE';
  nextFigmaTokenVerification = { valid: true };
  nextFigmaStoreResult = false;

  const connected = await callIpc('figma:connect', 'VALID_REPLACEMENT_VALUE');

  assert.deepEqual(connected, { success: false, error: 'secure_storage_unavailable' });
  assert.equal(storedFigmaToken, 'WORKING_TOKEN_VALUE');
});

test('a valid-at-creation Figma link records a persistent warning if the connection later becomes invalid', async () => {
  const activePollersBefore = await getActiveFigmaPollerCount();
  storedFigmaToken = 'initially-valid-token';
  nextFigmaScanResult = {
    files: [],
    assets: [],
    errors: [{ type: 'auth', message: 'Figma token invalid or not set' }],
    warnings: [],
    scopeEntries: [],
    candidateDiagnostics: {
      metadataFailureReasonCounts: { 'invalid-token': 1 },
      fileFetchFailureReasonCounts: {},
    },
  };

  const project = await callIpc(
    'projects:create',
    'Figma expires after creation',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  assert.ok(project && project.id);

  await waitForCondition(() => {
    const stored = fakeStoreInstance.data.projects.find(item => item.id === project.id);
    return !!(stored && stored.figmaSession && stored.figmaSession.sessionWarnings.includes(
      'Figma is not connected. Reconnect in Settings. No Figma assets will be captured until the connection is restored.'
    ));
  }, 'expired connection should become a persistent project warning');

  const warned = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(warned.figmaSession.trackedFiles[0].lockStatus, 'unresolved');
  assert.equal(warned.figmaSession.trackedFiles[0].statusReason, 'figma-connection-invalid');
  assert.equal(warned.files.length, 0);
  assert.equal(await getActiveFigmaPollerCount(), activePollersBefore);
  assert.equal(rendererMessages.some(message => message.channel === 'figma:auth-error'), true);

  await callIpc('projects:pause', project.id);
  const usageBeforeBlockedPackage = fakeStoreInstance.get('usage.packagesThisMonth');
  const blockedScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(blockedScan.error, /could not securely retrieve all Figma assets/i);
  const blockedOutput = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-expired-package-'));
  fs.rmSync(blockedOutput, { recursive: true, force: true });
  const blockedPackage = await callIpc('projects:package', project.id, blockedOutput);
  assert.match(blockedPackage.error, /could not securely retrieve all Figma assets/i);
  assert.equal(fs.existsSync(blockedOutput), false);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeBlockedPackage);

  // Route B r2 (C1 rule 5, §4 rule 4, D-20; #384 fix c1 MF-3): a connect
  // check sends /meta only, for every file, whatever the file's mode, and
  // never resolves the page.  A refused /meta is the file's "Version not
  // checked" note, not a broken connection: the disconnect's connection
  // warning clears and a click shows the file's real status.
  openFigmaTier1ForTests();
  nextFigmaTokenVerification = { valid: true, identity: testFigmaIdentity };
  const validationCallsBeforeReconnect = figmaLinkValidationCalls.length;
  nextFigmaLinkValidation = { valid: false, reason: 'access-denied' };
  const inaccessibleReconnect = await callIpc('figma:connect', 'replacement-without-file-access');
  assert.equal(inaccessibleReconnect.success, true);
  await waitForFigmaLinkChecksSettled();
  const stillBlocked = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(stillBlocked.figmaSession.trackedFiles[0].lockStatus, 'unresolved');
  assert.equal(stillBlocked.figmaSession.trackedFiles[0].statusReason, null, 'no file is called inaccessible on connect (D-20)');
  assert.equal(stillBlocked.figmaSession.trackedFiles[0].warning,
    "Crate couldn't check this file's version. Use Scan Now in Settings to read it.");
  assert.equal(stillBlocked.figmaSession.trackedFiles[0].versionCheckRefused, true);
  assert.equal(stillBlocked.figmaSession.sessionWarnings.includes(
    'Figma is not connected. Reconnect in Settings. No Figma assets will be captured until the connection is restored.'
  ), false, 'the disconnect\'s connection warning is cleared');
  assert.doesNotMatch(stillBlocked.figmaSession.warnings.join(' '), /Reconnect in Settings/);
  assert.equal(figmaLinkValidationCalls.length, validationCallsBeforeReconnect + 1);
  const inaccessibleReconnectScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(inaccessibleReconnectScan.error, /could not securely retrieve all Figma assets/i);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeBlockedPackage);

  // The file's own /meta answers this time (metaAnswered), which alone ends
  // the refusal.  The connect check still resolves no page (C1 rule 5).
  nextFigmaLinkValidation = { valid: true, metaAnswered: true, scope: {
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Verified Replacement Page',
    statusReason: null,
  } };
  nextFigmaScanResult = figmaScanResult([], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Verified Replacement Page',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);
  const reconnected = await callIpc('figma:connect', 'replacement-valid-token');
  assert.equal(reconnected.success, true);
  await waitForFigmaLinkChecksSettled();
  const recovered = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(recovered.figmaSession.sessionWarnings.includes(
    'Figma is not connected. Reconnect in Settings. No Figma assets will be captured until the connection is restored.'
  ), false);
  assert.equal(recovered.figmaSession.trackedFiles[0].lockStatus, 'unresolved', 'the page is resolved by a scan or Package, not by connect');
  assert.equal(recovered.figmaSession.trackedFiles[0].lockedPageName, null);
  assert.equal(recovered.figmaSession.trackedFiles[0].statusReason, null);
  assert.equal(recovered.figmaSession.trackedFiles[0].warning, null, 'an answered /meta ends the refusal');
  assert.equal(recovered.figmaSession.trackedFiles[0].versionCheckRefused, undefined);
  assert.equal(figmaLinkValidationCalls.length, validationCallsBeforeReconnect + 2);
  const recoveredScan = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(recoveredScan.error, undefined);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeBlockedPackage);
  const scanned = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(scanned.figmaSession.trackedFiles[0].lockStatus, 'locked', 'Package\'s read resolved the page');
  assert.equal(scanned.figmaSession.trackedFiles[0].lockedPageName, 'Verified Replacement Page');
});

test('disconnecting Figma preserves linked project state and marks it blocked until reconnect', async () => {
  storedFigmaToken = 'connected-token';
  const project = await callIpc(
    'projects:create',
    'Figma deliberate disconnect',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  await callIpc('projects:pause', project.id);

  const disconnected = await callIpc('figma:disconnect');
  assert.equal(disconnected.success, true);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles[0].key, 'FIG22');
  assert.equal(fresh.figmaSession.trackedFiles[0].statusReason, 'figma-connection-invalid');
  assert.match(fresh.figmaSession.warnings[0], /Reconnect in Settings/);

  nextFigmaScanResult = {
    files: [],
    assets: [],
    errors: [{ type: 'auth', message: 'Figma token invalid or not set' }],
    warnings: [],
    scopeEntries: [],
    candidateDiagnostics: {
      metadataFailureReasonCounts: { 'invalid-token': 1 },
      fileFetchFailureReasonCounts: {},
    },
  };
  const usageBefore = fakeStoreInstance.get('usage.packagesThisMonth');
  const blockedScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(blockedScan.error, /could not securely retrieve all Figma assets/i);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBefore);
});

test('figma:status counts linked watching projects separately from active pollers', async () => {
  const project = await callIpc(
    'projects:create',
    'Phase2-status-linked-project-count',
    'branding',
    'current-page',
    'https://www.figma.com/design/FIG22/Brand-Cloud?page-id=1%3A1'
  );

  let status = await callIpc('figma:status');
  assert.equal(status.connected, false);
  assert.equal(status.activeProjectCount, 1);
  assert.equal(status.activePollerCount, 0);

  figmaScanDelayMs = 80;
  nextFigmaScanResult = figmaScanResult([], []);
  const connectPromise = callIpc('figma:connect', 'test-token');

  await waitForActiveFigmaPollerCount(1);
  status = await callIpc('figma:status');
  assert.equal(status.connected, true);
  assert.equal(status.autoTracking, true);
  assert.equal(status.activeProjectCount, 1);
  assert.equal(status.activePollerCount, 1);

  const connected = await connectPromise;
  assert.equal(connected.success, true);
  await waitForActiveFigmaPollerCount(1);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaTrackedFiles.length, 1);
});

test('Figma rate-limit diagnostics enter cooldown and surface a safe project warning', async () => {
  const project = await createLinkedFigmaProject('Figma Rate Limit Cooldown');
  let downloadRequests = 0;
  fetchHandler = async () => {
    downloadRequests += 1;
    return { ok: true, status: 200, buffer: async () => Buffer.from('must not download') };
  };
  nextFigmaScanResult = figmaRateLimitedScanResult(60_000, [{
    url: 'https://cdn.figma.example/partial-rate-limit.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'partial-rate-limit',
    imageRef: 'partial-rate-limit-ref',
    name: 'Partial Rate Limit',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const firstScan = await callIpc('figma:scan-project', project.id);
  assert.equal(firstScan.success, false);
  assert.equal(firstScan.rateLimited, true);
  assert.equal(figmaScanInvocationCount, 1);

  const rateLimitedProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const tracked = rateLimitedProject.figmaSession.trackedFiles[0];
  assert.equal(tracked.lockStatus, 'unresolved');
  assert.equal(tracked.statusReason, 'figma-current-page-rate-limited');
  assert.equal(tracked.failureCategory, 'rate-limited');
  assert.match(tracked.warning, /rate limiting/i);
  assert.equal(tracked.warning.includes('figma.com'), false);
  assert.equal(tracked.warning.includes('token'), false);
  assert.equal(rateLimitedProject.files.length, 0);
  assert.equal(downloadRequests, 0, 'a rate-limited live scan must discard partial assets before download');
  assert.ok(rateLimitedProject.figmaSession.rateLimitRetryAt > Date.now());

  setFigmaDownloadResponse('should not download during cooldown');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/rate-limit-follow-up.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-rate-follow-up',
    imageRef: 'img-rate-follow-up',
    name: 'Rate Limit Follow Up',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const secondScan = await callIpc('figma:scan-project', project.id);
  assert.equal(secondScan.success, false);
  assert.equal(secondScan.rateLimited, true);
  assert.equal(figmaScanInvocationCount, 1, 'cooldown should prevent an immediate second API scan');
  const cooldownMessage = [...rendererMessages].reverse().find(message => message.channel === 'figma:scan-complete');
  assert.ok(cooldownMessage.data.retryAfterMs > 0);
  assert.equal(cooldownMessage.data.retryAt, rateLimitedProject.figmaSession.rateLimitRetryAt);
  const afterCooldownSkip = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(afterCooldownSkip.files.length, 0);

  const scanNow = await callIpc('figma:scan-now');
  assert.equal(scanNow.success, false);
  assert.equal(scanNow.rateLimitedCount, 1);
  assert.equal(figmaScanInvocationCount, 1, 'scan-now must honor the active cooldown without another API scan');
});

test('authoritative Figma scope recovery clears stale file-access and scope categories', async () => {
  const project = await createLinkedFigmaProject('Figma Failure Category Recovery');
  const failureScopes = [
    {
      fileFetchFailureReason: 'file-not-found',
      statusReason: 'figma-current-page-file-fetch-failed',
      fileFetchStatus: 'failed',
      assetFetchStatus: 'not-attempted',
      warning: 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.',
      expectedCategory: 'file-access',
    },
    {
      fileFetchFailureReason: null,
      statusReason: 'figma-current-page-requested-page-not-found',
      fileFetchStatus: 'success',
      assetFetchStatus: 'not-attempted',
      warning: 'Current Page Only could not resolve the requested Figma page. No Figma assets will be captured for this file in this session.',
      expectedCategory: 'scope',
    },
  ];

  for (const failureScope of failureScopes) {
    nextFigmaScanResult = figmaScanResult([], [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'unresolved',
      lockedPageId: null,
      lockedPageName: null,
      statusReason: failureScope.statusReason,
      warning: failureScope.warning,
      fileFetchStatus: failureScope.fileFetchStatus,
      fileFetchFailureReason: failureScope.fileFetchFailureReason,
      assetFetchStatus: failureScope.assetFetchStatus,
    }]);
    const failedScan = await callIpc('figma:scan-project', project.id);
    assert.equal(failedScan.success, true);

    let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, failureScope.expectedCategory);

    nextFigmaScanResult = figmaScanResult([], [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Page One',
      statusReason: null,
      failureCategory: null,
      warning: null,
      fileFetchStatus: 'success',
      fileFetchFailureReason: null,
      assetFetchStatus: 'success',
    }]);
    const recoveredScan = await callIpc('figma:scan-project', project.id);
    assert.equal(recoveredScan.success, true);

    fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, null);
  }
});

test('Figma rate-limit entry explicitly records the rate-limited failure category', async () => {
  const project = await createLinkedFigmaProject('Figma Explicit Rate Limit Category');
  nextFigmaScanResult = {
    files: [{ key: 'FIG22', name: 'Brand Cloud', isTracked: true }],
    assets: [],
    rateLimited: true,
    errors: [],
    warnings: [],
    scopeEntries: [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Page One',
      statusReason: null,
      warning: null,
      fileFetchStatus: 'success',
      fileFetchFailureReason: null,
      assetFetchStatus: 'success',
    }],
  };

  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, false);
  assert.equal(scan.rateLimited, true);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, 'rate-limited');
});

test('Figma rate-limit cleanup preserves an unrelated current failure category', async () => {
  const project = await createLinkedFigmaProject('Figma Preserve Non Rate Limit Category');
  const rateLimitWarning = 'Figma is temporarily rate limiting this scan. Crate will retry after a cooldown; no Figma assets will be captured for this file in this session until Figma allows the request.';
  const projects = fakeStoreInstance.get('projects');
  const storedProject = projects.find(item => item.id === project.id);
  const trackedFile = storedProject.figmaSession.trackedFiles[0];
  trackedFile.failureCategory = 'file-access';
  trackedFile.statusReason = 'figma-current-page-rate-limited';
  trackedFile.warning = rateLimitWarning;
  storedProject.figmaSession.warnings = [rateLimitWarning];
  delete storedProject.figmaSession.rateLimitRetryAt;
  fakeStoreInstance.set('projects', projects);

  nextFigmaScanResult = figmaScanResult([], []);
  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, true);

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, 'file-access');
  assert.equal(fresh.figmaSession.trackedFiles[0].statusReason, null);
  assert.equal(fresh.figmaSession.trackedFiles[0].warning, null);
});

test('live scan stops real Figma API requests after an image-map rate limit', async () => {
  const project = await createLinkedFigmaProject('Figma Live Request Latch');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async (rawUrl) => {
    const url = new URL(rawUrl);
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: new Date().toISOString() } });
    }
    if (endpoint === '/v1/files/FIG22') {
      return figmaApiResponse(200, {
        document: {
          id: '0:0',
          type: 'DOCUMENT',
          children: [{
            id: '1:1',
            type: 'CANVAS',
            name: 'Page One',
            children: [{
              id: '2:1',
              type: 'RECTANGLE',
              name: 'Hero',
              fills: [{ type: 'IMAGE', imageRef: 'img-live-rate-limit' }],
            }],
          }],
        },
      });
    }
    if (endpoint === '/v1/files/FIG22/images') {
      return figmaApiResponse(429, {}, { 'retry-after': '90' });
    }
    throw new Error(`Unexpected Figma API request after rate limit: ${endpoint}`);
  };

  const scan = await callIpc('figma:scan-project', project.id);

  assert.equal(scan.success, false);
  assert.equal(scan.rateLimited, true);
  assert.deepEqual(apiRequests, [
    '/v1/files/FIG22/meta',
    '/v1/files/FIG22',
    '/v1/files/FIG22/images',
  ]);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
});

test('Figma cooldown survives pause and restart until package-time recovery succeeds', async () => {
  const project = await createLinkedFigmaProject('Figma Restart Cooldown');
  nextFigmaScanResult = figmaRateLimitedScanResult(1_000);

  const firstScan = await callIpc('figma:scan-project', project.id);
  assert.equal(firstScan.success, false);
  assert.equal(firstScan.rateLimited, true);
  assert.equal(figmaScanInvocationCount, 1);

  const rateLimitedProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const retryAt = rateLimitedProject.figmaSession.rateLimitRetryAt;
  const usageBeforeRecovery = fakeStoreInstance.get('usage.packagesThisMonth');
  assert.ok(retryAt > Date.now());
  assert.equal(rateLimitedProject.figmaSession.trackedFiles[0].failureCategory, 'rate-limited');

  await callIpc('projects:pause', project.id);
  await callIpc('projects:start-watching', project.id);
  await new Promise(resolve => originalSetTimeout(resolve, 30));

  const restartedProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(restartedProject.status, 'watching');
  assert.equal(restartedProject.figmaSession.rateLimitRetryAt, retryAt);
  assert.match(restartedProject.figmaSession.warnings.join(' '), /rate limiting/i);
  assert.equal(figmaScanInvocationCount, 1, 'restart must not bypass the persisted cooldown');

  const callsBeforeBlockedPackageScan = figmaScanInvocationCount;
  const blockedPackageScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(blockedPackageScan.error, /could not securely retrieve all Figma assets/i);
  assert.equal(figmaScanInvocationCount, callsBeforeBlockedPackageScan);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeRecovery);

  const successfulScopeEntries = [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }];
  nextFigmaScanResult = figmaScanResult([], successfulScopeEntries);
  await new Promise(resolve => originalSetTimeout(resolve, Math.max(0, retryAt - Date.now()) + 30));

  const callsBeforeRecovery = figmaScanInvocationCount;
  let recoveredPackageScan = await callIpc('projects:pre-package-scan', project.id);
  while (recoveredPackageScan && recoveredPackageScan.figmaImport) {
    recoveredPackageScan = await callIpc('projects:pre-package-scan', project.id);
  }
  assert.equal(recoveredPackageScan.error, undefined);
  // PR #385 (run 348): the click imports (one read), then its package scan
  // checks the version and reuses that import.  This test's parser stub
  // answers both through autoTrackScan, so it counts two; at the HTTP
  // boundary the second is a version check only (OC-04).
  assert.equal(figmaScanInvocationCount, callsBeforeRecovery + 2);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeRecovery);

  const recoveredProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(recoveredProject.figmaSession.rateLimitRetryAt, undefined);
  assert.equal(recoveredProject.figmaSession.trackedFiles[0].failureCategory, null);
  assert.equal(recoveredProject.figmaSession.warnings.some(warning => /rate limiting/i.test(warning)), false);
});

test('Figma rate limiting without a usable retry duration uses the bounded fallback', async () => {
  const project = await createLinkedFigmaProject('Figma Rate Limit Fallback');
  nextFigmaScanResult = figmaRateLimitedScanResult(null);
  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, false);
  assert.equal(scan.rateLimited, true);

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const retryDelay = fresh.figmaSession.rateLimitRetryAt - Date.now();
  assert.ok(retryDelay <= (10 * 60 * 1000));
  assert.ok(retryDelay >= (10 * 60 * 1000) - 1000);
});

test('figmaSession snapshot reads tracked files from the project, not settings', async () => {
  // Even if (legacy) settings.figmaTrackedFiles is somehow non-empty,
  // a fresh project with no per-project link must still produce an empty session.
  const project = await callIpc(
    'projects:create',
    'Phase2-snapshot-source-of-truth',
    'branding',
    'current-page',
    null
  );

  // settings:update is whitelisted, so we
  // can't poison settings.figmaTrackedFiles via IPC. That's the point: even if
  // the legacy global tracking still existed in storage, the snapshot ignores it.
  const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  assert.deepEqual(fresh.figmaTrackedFiles, []);
  assert.equal(fresh.figmaSession.trackedFiles.length, 0);

  // Settings whitelist enforces the clean break: figmaTrackedFiles is no
  // longer an allowed setting key.
  const settingsBefore = await callIpc('settings:get');
  assert.equal(settingsBefore.figmaTrackedFiles, undefined);
  await callIpc('settings:update', 'figmaTrackedFiles', [{ key: 'INJECT', url: 'x' }]);
  const settingsAfter = await callIpc('settings:get');
  assert.equal(settingsAfter.figmaTrackedFiles, undefined);
});

test('legacy Figma project without figmaScopeMode defaults its session to Current Page Only', async () => {
  // PR #385 (relay 2): creating with a link is a link save; the legacy
  // edits below start after the creation's own work has ended.
  nextFigmaScanResult = figmaScanResult([], []);
  const project = await createConnectedFigmaProject('Legacy Missing Figma Scope');

  const legacy = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  delete legacy.figmaScopeMode;
  delete legacy.figmaSession;

  const fresh = await rebuildFigmaSessionViaScan(project.id);
  assert.equal(fresh.figmaScopeMode, undefined);
  assert.equal(fresh.figmaSession.scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageId, '1:1');
});

test('legacy Figma project with invalid figmaScopeMode defaults its session to Current Page Only', async () => {
  // PR #385 (relay 2): creating with a link is a link save; the legacy
  // edits below start after the creation's own work has ended.
  nextFigmaScanResult = figmaScanResult([], []);
  const project = await createConnectedFigmaProject('Legacy Invalid Figma Scope');

  const legacy = (await callIpc('projects:get-all')).find(p => p.id === project.id);
  legacy.figmaScopeMode = 'legacy-entire-file';
  legacy.figmaSession = {
    scopeMode: 'entire-file',
    startedAt: legacy.watchStartedAt,
    teamIds: [],
    trackedFiles: [{
      key: 'FIG22',
      url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1',
      scopeMode: 'entire-file',
      lockStatus: 'entire-file',
      lockedPageId: null,
      lockedPageName: null,
    }],
    warnings: [],
  };

  const fresh = await rebuildFigmaSessionViaScan(project.id);
  assert.equal(fresh.figmaScopeMode, 'legacy-entire-file');
  assert.equal(fresh.figmaSession.scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles.length, 1);
  assert.equal(fresh.figmaSession.trackedFiles[0].scopeMode, 'current-page');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked');
  assert.equal(fresh.figmaSession.trackedFiles[0].lockedPageId, '1:1');
});

test('legacy persisted unresolved Current Page session remains excluded at package time', async () => {
  const project = await callIpc(
    'projects:create',
    'Legacy unresolved Figma package',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  await callIpc('projects:pause', project.id);

  const projects = fakeStoreInstance.get('projects');
  const legacy = projects.find(item => item.id === project.id);
  legacy.figmaSession.trackedFiles[0].lockStatus = 'unresolved';
  legacy.figmaSession.trackedFiles[0].lockedPageId = null;
  legacy.figmaSession.trackedFiles[0].lockedPageName = null;
  legacy.figmaSession.trackedFiles[0].statusReason = 'figma-current-page-file-fetch-failed';
  legacy.figmaSession.trackedFiles[0].warning = 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.';
  legacy.figmaSession.warnings = [legacy.figmaSession.trackedFiles[0].warning];
  fakeStoreInstance.set('projects', projects);

  nextFigmaScanResult = figmaScanResult([], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'unresolved',
    lockedPageId: null,
    lockedPageName: null,
    statusReason: 'figma-current-page-file-fetch-failed',
    warning: 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.',
    fileFetchStatus: 'failed',
    fileFetchFailureReason: 'file-not-found',
    assetFetchStatus: 'not-attempted',
  }]);
  const usageBefore = fakeStoreInstance.get('usage.packagesThisMonth');
  const scan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(scan.error, /could not securely retrieve all Figma assets/i);
  const categorized = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(categorized.figmaSession.trackedFiles[0].failureCategory, 'file-access');

  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-legacy-unresolved-'));
  fs.rmSync(outputDir, { recursive: true, force: true });
  const packaged = await callIpc('projects:package', project.id, outputDir);
  assert.match(packaged.error, /could not securely retrieve all Figma assets/i);
  assert.equal(fs.existsSync(outputDir), false);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBefore);
});

test('package-time Current Page scope blocks when the Figma file fetch succeeds but page resolution is unresolved', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-package-unresolved-scope-'));
  try {
    const project = await createLinkedFigmaProject('Figma Unresolved Package Scope');
    nextFigmaScanResult = figmaScanResult([], [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      scopeMode: 'current-page',
      lockStatus: 'unresolved',
      lockedPageId: null,
      lockedPageName: null,
      statusReason: 'figma-current-page-requested-page-not-found',
      fileFetchStatus: 'success',
      fileFetchFailureReason: null,
      assetFetchStatus: 'not-attempted',
    }]);

    const usageBefore = fakeStoreInstance.get('usage.packagesThisMonth');
    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.match(scan.error, /could not securely retrieve all Figma assets/i);
    const categorized = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(categorized.figmaSession.trackedFiles[0].failureCategory, 'scope');
    // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
    // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
    assert.equal(categorized.figmaAssetBaselinePendingAt, undefined);
    assert.equal(categorized.figmaAssetBaselineEstablishedAt, undefined);

    const outputDir = path.join(tmpRoot, 'out');
    const packaged = await callIpc('projects:package', project.id, outputDir);
    assert.match(packaged.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(outputDir), false);
    assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBefore);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('package-time Current Page scope rejects a validated page that mismatches persisted page identity', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-package-mismatched-scope-'));
  try {
    const project = await createLinkedFigmaProject('Figma Mismatched Package Scope');
    const storedProjects = fakeStoreInstance.get('projects');
    const storedProject = storedProjects.find(item => item.id === project.id);
    storedProject.figmaSession.trackedFiles[0].lockedPageId = '1:1';
    fakeStoreInstance.set('projects', storedProjects);
    nextFigmaScanResult = figmaScanResult([], [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '2:2',
      lockedPageName: 'Unexpected Page',
      statusReason: null,
      fileFetchStatus: 'success',
      fileFetchFailureReason: null,
      assetFetchStatus: 'success',
    }]);

    const usageBefore = fakeStoreInstance.get('usage.packagesThisMonth');
    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.match(scan.error, /could not securely retrieve all Figma assets/i);

    const outputDir = path.join(tmpRoot, 'out');
    const packaged = await callIpc('projects:package', project.id, outputDir);
    assert.match(packaged.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(outputDir), false);
    assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBefore);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Current Page Only without a page-linked URL is rejected before project persistence', async () => {
  const before = await callIpc('projects:get-all');
  const result = await callIpc(
    'projects:create',
    'Figma No Page Lock',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud'
  );

  assert.deepEqual(result, { error: 'figma_scope_unresolved' });
  assert.equal(figmaLinkValidationCalls.length, 0, 'missing page context should fail before any Figma request');
  assert.deepEqual(await callIpc('projects:get-all'), before);
});

test('explicit Entire File still packages Figma assets from any page', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-entire-'));
  try {
    const project = await callIpc(
      'projects:create',
      'Figma Explicit Entire',
      'branding',
      'entire-file',
      'https://www.figma.com/file/FIG22/Brand-Cloud'
    );
    const assetPath = path.join(tmpRoot, 'entire-file-asset.png');
    fs.writeFileSync(assetPath, 'entire file asset');
    await addFigmaAutoFileToProject(project.id, assetPath, {
      figmaPageId: '2:2',
      figmaPageName: 'Other Page',
      figmaScopeMode: 'entire-file',
    });

    const fresh = (await callIpc('projects:get-all')).find(p => p.id === project.id);
    assert.equal(fresh.figmaScopeMode, 'entire-file');
    assert.equal(fresh.figmaSession.scopeMode, 'entire-file');

    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    assert.equal(result.embeddedCount, 0);
    assert.equal(result.totalFiles, 1);
    assert.deepEqual(result.errors, []);
    assert.equal(fs.readFileSync(path.join(packageFolder(outputDir, 'Figma Explicit Entire'), 'PNG', 'entire-file-asset.png'), 'utf8'), 'entire file asset');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('explicit Current Page Only packages only locked-page Figma assets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-current-'));
  try {
    storedFigmaToken = 'test-token';
    const project = await callIpc(
      'projects:create',
      'Figma Explicit Current',
      'branding',
      'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
    );
    // PR #385 (run 348): creating with a link starts its first import (a link
    // save); let it end before rows are added by hand.
    await waitForCondition(() => !globalThis.__crateTestFigmaFirstImportRunning(project.id),
      'the creation\'s first import ended', 3000);
    const inScopePath = path.join(tmpRoot, 'in-scope.png');
    const outOfScopePath = path.join(tmpRoot, 'out-of-scope.png');
    fs.writeFileSync(inScopePath, 'in scope asset');
    fs.writeFileSync(outOfScopePath, 'out of scope asset');
    await addFigmaAutoFileToProject(project.id, inScopePath, {
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    });
    await addFigmaAutoFileToProject(project.id, outOfScopePath, {
      figmaPageId: '2:2',
      figmaPageName: 'Page Two',
    });

    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    assert.equal(result.embeddedCount, 0);
    assert.equal(result.totalFiles, 1);
    assert.deepEqual(result.errors, []);

    const packagedFolder = packageFolder(outputDir, 'Figma Explicit Current');
    assert.equal(fs.readFileSync(path.join(packagedFolder, 'PNG', 'in-scope.png'), 'utf8'), 'in scope asset');
    assert.equal(fs.existsSync(path.join(packagedFolder, 'out-of-scope.png')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parser-shaped Figma assets retain fileKey for Current Page Only packaging', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-parser-key-'));
  try {
    const project = await createLinkedFigmaProject('Figma Parser FileKey Package');
    setFigmaDownloadResponse('parser file key asset');
    nextFigmaScanResult = figmaScanResult([{
      url: 'https://cdn.figma.example/parser-key.png?token=SHOULD_NOT_APPEAR_TOKEN',
      nodeId: 'node-parser-key',
      imageRef: 'img-parser-key',
      name: 'Parser Key Asset',
      format: 'png',
      fileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    }], [{
      fileKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Page One',
      warning: null,
      fileFetchStatus: 'success',
      assetFetchStatus: 'success',
    }]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    const scanned = await waitForProject(project.id, item => item.files.length === 1, 'Figma asset should enter the ledger');
    assert.equal(scanned.files[0].figmaFileKey, 'FIG22');
    assert.equal(scanned.files[0].figmaAssetKey, 'img-parser-key');
    assert.equal(scanned.files[0].figmaAssetDedupKey, 'FIG22:img-parser-key');

    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    const hydrated = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(hydrated && hydrated.error, undefined);

    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    assert.equal(result.totalFiles, 1);
    assert.deepEqual(result.errors, []);

    const packagedFolder = packageFolder(outputDir, 'Figma Parser FileKey Package');
    assert.equal(fs.readFileSync(path.join(packagedFolder, 'PNG', 'Parser Key Asset.png'), 'utf8'), 'parser file key asset');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function laneAsset(name) {
  return {
    url: `https://cdn.figma.example/${name}.png?token=SHOULD_NOT_APPEAR_TOKEN`,
    nodeId: `node-${name}`,
    imageRef: `img-${name}`,
    name: `Asset ${name}`,
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  };
}

const LANE_SCOPE_ENTRY = {
  fileKey: 'FIG22',
  primaryKey: 'FIG22',
  fileName: 'Brand Cloud',
  scopeMode: 'current-page',
  lockStatus: 'locked',
  lockedPageId: '1:1',
  lockedPageName: 'Page One',
  warning: null,
  fileFetchStatus: 'success',
  assetFetchStatus: 'success',
};

function figmaAutoCount(project) {
  return (project.files || []).filter(file => file.source === 'figma-auto').length;
}

async function projectById(projectId) {
  return (await callIpc('projects:get-all')).find(item => item.id === projectId);
}

// PR-3b-2 (plan §5.2): packaging waits only for a Figma commit, never for a
// read or its downloads (the renderer's pre-package scan joins or repeats the
// read).  A successful package ends the watch session, so a read still
// downloading then writes nothing.
test('packaging does not wait for a Figma read in progress, and the read writes nothing after packaging ends the session', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-package-wait-'));
  try {
    const project = await createLinkedFigmaProject('Figma Package Waits For Scan');
    setFigmaDownloadResponse('first figma asset');
    const readEntry = { ...LANE_SCOPE_ENTRY, readDecision: 'read' };
    nextFigmaScanResult = figmaScanResult([laneAsset('first')], [readEntry]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(figmaAutoCount(await projectById(project.id)), 1);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);

    const download = setGatedFigmaDownloadResponse('second figma asset');
    nextFigmaScanResult = figmaScanResult([laneAsset('first'), laneAsset('second')], [readEntry]);
    const scanPromise = callIpc('figma:scan-project', project.id);
    await download.started;

    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1, 'only the asset already in the project is packaged');
    assert.equal(figmaAutoCount(await projectById(project.id)), 1, 'nothing landed during packaging');

    download.release();
    const scan = await scanPromise;
    assert.equal(scan.success, true);
    await new Promise(resolve => originalSetTimeout(resolve, 50));
    const after = await projectById(project.id);
    assert.notEqual(after.status, 'watching', 'packaging stopped watching');
    assert.equal(figmaAutoCount(after), 1, 'the read of the ended session writes nothing');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function existingDecisionSnapshot(count = 20) {
  return figmaScanResult(Array.from({ length: count }, (_, index) => ({
    url: `https://cdn.figma.example/initial-${index}.png`, imageRef: `initial-${index}`,
    name: `Initial ${index}`, format: 'png', figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1', figmaPageName: 'Page One',
  })), [{
    fileKey: 'FIG22', scopeMode: 'current-page', lockStatus: 'locked',
    fileFetchStatus: 'success', assetFetchStatus: 'success',
    lockedPageId: '1:1', lockedPageName: 'Page One', warning: null,
  }]);
}

function setDistinctDecisionFigmaDownloadResponse() {
  // Different cloud image identities represent different bytes in these tests.
  // Same-content exclusion is exercised separately below.
  fetchHandler = async rawUrl => ({
    ok: true, status: 200,
    buffer: async () => Buffer.from('synthetic decision asset:' + String(rawUrl)),
    json: async () => ({}),
  });
}

function installDecisionFigmaScopeFixture(projectId) {
  // Historical decision repair requires a tracked, connected page receipt.
  // Do not inherit first-project startup/disconnected session state.
  const project = fakeStoreInstance.data.projects.find(item => item.id === projectId);
  const tracked = { key: 'FIG22', url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1' };
  project.figmaTrackedFiles = [tracked];
  project.figmaSession = {
    startedAt: project.watchStartedAt, scopeMode: 'current-page', teamIds: [], warnings: [],
    trackedFiles: [{ ...tracked, scopeMode: 'current-page', lockStatus: 'locked',
      lockedPageId: '1:1', lockedPageName: 'Page One' }],
  };
}

function reloadDecisionTestStore() {
  fs.mkdirSync(path.dirname(fakeStoreInstance.path), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fakeStoreInstance.path, JSON.stringify(fakeStoreInstance.data), { mode: 0o600 });
  fakeStoreInstance.data = JSON.parse(fs.readFileSync(fakeStoreInstance.path, 'utf8'));
}

test('complete initial Figma snapshot offers an existing-assets decision and bulk skip/include', async () => {
  const project = await createLinkedFigmaProject('Figma Initial Decision');
  setFigmaDownloadResponse('synthetic existing asset');
  nextFigmaScanResult = existingDecisionSnapshot();
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.filter(file => file.assetOrigin === 'existing').length, 20);
  const initialStatus = fresh.assetBaseline.status;
  const initialReview = await callIpcRaw('projects:prepare-package-review', project.id);
  const skipped = await callIpc('projects:set-existing-assets-decision', project.id, 'skip');
  assert.equal(skipped.success, true, `bulk skip failed: ${skipped.error}`);
  assert.equal(initialStatus, 'decision-required');
  assert.equal(initialReview.error, 'asset_baseline_decision_required');
  assert.equal(skipped.project.excludedAssetKeys.length, 20);
  const skippedKeys = [...skipped.project.excludedAssetKeys];
  reloadDecisionTestStore();
  nextFigmaScanResult = existingDecisionSnapshot(21);
  await callIpc('figma:scan-project', project.id);
  const reloaded = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(reloaded.excludedAssetKeys, skippedKeys);
  assert.equal(reloaded.files.find(file => file.figmaAssetIdentity === 'initial-20').assetOrigin, 'added');
  const included = await callIpc('projects:set-existing-assets-decision', project.id, 'include');
  assert.equal(included.success, true);
  assert.equal(included.project.excludedAssetKeys.length, 0);
  const firstKey = included.project.files[0].fileId || included.project.files[0].path;
  await callIpc('projects:remove-file', project.id, firstKey);
  reloadDecisionTestStore();
  await callIpc('figma:scan-project', project.id);
  const individual = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(individual.excludedAssetKeys, [firstKey]);
  assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).project.excludedAssetKeys.length, 0);
});

test('complete Figma refresh repairs an older Existing decision gap without guessing Added origin', async () => {
  for (const [baselineStatus, existingCount] of [['awaiting-first-scan', 1], ['empty', 1], ['empty', 2]]) {
    storedFigmaToken = null;
    const project = await createLinkedFigmaProject(`Figma older ${baselineStatus}`);
    installDecisionFigmaScopeFixture(project.id);
    setDistinctDecisionFigmaDownloadResponse();
    nextFigmaScanResult = existingDecisionSnapshot(existingCount);
    await callIpc('figma:scan-project', project.id);
    const stored = fakeStoreInstance.data.projects.find(item => item.id === project.id);
    const marker = stored.figmaAssetBaselineEstablishedAt;
    const firstExistingKey = stored.files[0].fileId || stored.files[0].path;
    stored.assetBaseline = { schemaVersion: 1, status: baselineStatus, decision: null, establishedAt: null };
    stored.excludedAssetKeys = [firstExistingKey];
    reloadDecisionTestStore();
    nextFigmaScanResult = existingDecisionSnapshot(existingCount + 1);
    nextFigmaScanResult.errors = ['incomplete synthetic snapshot'];
    await callIpc('figma:scan-project', project.id);
    let current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(current.assetBaseline.status, baselineStatus, 'a marker alone is not a complete snapshot');
    nextFigmaScanResult = existingDecisionSnapshot(existingCount + 1);
    await callIpc('figma:scan-project', project.id);
    current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(current.assetBaseline.status, 'decision-required');
    assert.equal(current.figmaAssetBaselineEstablishedAt, marker);
    assert.equal(current.files.find(file => file.figmaAssetIdentity === `initial-${existingCount}`).assetOrigin, 'added');
    assert.deepEqual(current.excludedAssetKeys, [current.files[0].fileId || current.files[0].path]);
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);
  }
});

test('delayed first Figma assets honor prior decisions without overriding individual choices', async () => {
  for (const status of ['included', 'skipped', 'legacy-included']) {
    storedFigmaToken = null;
    const project = await createLinkedFigmaProject(`Prior ${status}`);
    installDecisionFigmaScopeFixture(project.id);
    const stored = fakeStoreInstance.data.projects.find(item => item.id === project.id);
    stored.assetBaseline = { schemaVersion: 1, status, decision: status === 'skipped' ? 'skip' : 'include', establishedAt: 1 };
    setDistinctDecisionFigmaDownloadResponse();
    nextFigmaScanResult = existingDecisionSnapshot(2);
    await callIpc('figma:scan-project', project.id);
    let current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(current.assetBaseline.status, status);
    assert.equal(current.excludedAssetKeys.length, status === 'skipped' ? 2 : 0);
    await callIpc('projects:remove-file', project.id, current.files[0].path);
    const exclusions = [...(await callIpc('projects:get-all')).find(item => item.id === project.id).excludedAssetKeys];
    reloadDecisionTestStore();
    nextFigmaScanResult = existingDecisionSnapshot(3);
    await callIpc('figma:scan-project', project.id);
    current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(current.assetBaseline.status, status);
    assert.deepEqual(current.excludedAssetKeys, exclusions);
    assert.equal(current.files.find(file => file.figmaAssetIdentity === 'initial-2').assetOrigin, 'added');
  }
});


test('Figma same-content new identity honors persisted individual exclusion and Restore', async () => {
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Figma identical content exclusion');
  installDecisionFigmaScopeFixture(project.id);
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('intentionally identical cloud asset bytes');
  nextFigmaScanResult = existingDecisionSnapshot(2);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  let current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(current.files.length, 2);
  const excludedKey = current.files.find(file => file.figmaAssetIdentity === 'initial-0').path;
  await callIpc('projects:remove-file', project.id, excludedKey);
  reloadDecisionTestStore();
  nextFigmaScanResult = existingDecisionSnapshot(3);
  await callIpc('figma:scan-project', project.id);
  current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(current.excludedAssetKeys, [excludedKey]);
  assert.equal(current.files.some(file => file.figmaAssetIdentity === 'initial-2'), false,
    'different cloud identity must not resurrect exact individually excluded content');
  await callIpc('projects:remove-file', project.id, excludedKey);
  await callIpc('figma:scan-project', project.id);
  current = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.deepEqual(current.excludedAssetKeys, []);
  assert.equal(current.files.some(file => file.figmaAssetIdentity === 'initial-2'), true);
});

test('Figma asset scan records cloud resource materialization provenance after ledger add', async () => {
  const project = await createLinkedFigmaProject('Figma Provenance Materialized');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('hero image bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/signed/SHOULD_NOT_APPEAR_URL?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-hero',
    imageRef: 'img-hero',
    name: 'Hero Image',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);

  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, true);

  const fresh = await waitForProject(project.id, item => item.files.length === 1, 'Figma asset should be added');
  const file = fresh.files[0];
  assert.equal(file.source, 'figma-auto');
  assert.equal(file.figmaFileKey, 'FIG22');
  assert.equal(file.figmaFileName, 'Brand Cloud');
  assert.equal(file.figmaPageId, '1:1');
  assert.equal(file.figmaPageName, 'Page One');
  assert.equal(file.figmaScopeMode, 'current-page');
  assert.equal(file.figmaAssetKey, 'img-hero');
  assert.equal(file.figmaAssetDedupKey, 'FIG22:img-hero');
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'hero image bytes');

  const cloudNodes = getProvenanceNodes(fresh, NODE_TYPES.CLOUD_DOCUMENT);
  const resourceNodes = getProvenanceNodes(fresh, NODE_TYPES.EMBEDDED_RESOURCE);
  const materializedEdges = getProvenanceEdges(fresh, EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE);
  assert.equal(cloudNodes.length, 1);
  assert.equal(resourceNodes.length, 1);
  assert.equal(materializedEdges.length, 1);
  assert.equal(cloudNodes[0].provider, 'figma');
  assert.equal(cloudNodes[0].fileKey, 'FIG22');
  assert.equal(cloudNodes[0].pageId, '1:1');
  assert.equal(resourceNodes[0].provider, 'figma');
  assert.equal(resourceNodes[0].resourceKey, 'img-hero');
  assert.equal(resourceNodes[0].cloudDocumentNodeId, cloudNodes[0].id);
  assert.equal(materializedEdges[0].subjectNodeId, resourceNodes[0].id);
  assert.equal(materializedEdges[0].confidence.band, 'confirmed');

  const provenanceText = JSON.stringify(fresh.provenance);
  assert.equal(provenanceText.includes('SHOULD_NOT_APPEAR_URL'), false);
  assert.equal(provenanceText.includes('SHOULD_NOT_APPEAR_TOKEN'), false);
});

test('oversized Figma asset is rejected before cache or provenance mutation', async () => {
  const project = await createLinkedFigmaProject('Figma Oversized Asset');
  establishEmptyFigmaBaseline(project.id);
  let bodyRead = false;
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-length'
          ? String(FIGMA_NETWORK_LIMITS.assetResponseBytes + 1)
          : null;
      },
    },
    buffer: async () => {
      bodyRead = true;
      return Buffer.from('must not be read');
    },
  });
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/oversized.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-oversized',
    imageRef: 'img-oversized',
    name: 'Oversized',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const { output } = await captureConsole(async () => {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(bodyRead, false);
  assert.equal(fresh.files.length, 0);
  assert.equal(getProvenanceNodes(fresh, NODE_TYPES.CLOUD_DOCUMENT).length, 0);
  assert.equal(getProvenanceNodes(fresh, NODE_TYPES.EMBEDDED_RESOURCE).length, 0);
  assert.equal(getProvenanceEdges(fresh, EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE).length, 0);
  assert.equal(output.includes('SHOULD_NOT_APPEAR_TOKEN'), false);
  assert.equal(output.includes('cdn.figma.example'), false);
});

test('pre-package Figma download failure blocks output until a clean retry succeeds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-download-block-'));
  try {
    const project = await createLinkedFigmaProject('Figma Download Block');
    establishEmptyFigmaBaseline(project.id);
    const asset = {
      url: 'https://cdn.figma.example/oversized.png?token=SHOULD_NOT_APPEAR_TOKEN',
      nodeId: 'node-oversized',
      imageRef: 'img-oversized',
      name: 'Oversized',
      format: 'png',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    };
    const successfulScopeEntries = [{
      fileKey: 'FIG22',
      primaryKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Page One',
      warning: null,
      fileFetchStatus: 'success',
      fileFetchFailureReason: null,
      assetFetchStatus: 'success',
    }];
    nextFigmaScanResult = figmaScanResult([asset], successfulScopeEntries);
    fetchHandler = async () => ({
      ok: true,
      status: 200,
      headers: {
        get(name) {
          return String(name).toLowerCase() === 'content-length'
            ? String(FIGMA_NETWORK_LIMITS.assetResponseBytes + 1)
            : null;
        },
      },
      buffer: async () => Buffer.from('must not be read'),
    });

    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.match(scan.error, /could not securely retrieve all Figma assets/i);
    const failedProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(failedProject.figmaAssetBaselinePendingAt, undefined);

    const outputDir = path.join(tmpRoot, 'blocked-output');
    const blocked = await callIpc('projects:package', project.id, outputDir);
    assert.match(blocked.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(outputDir), false);

    let mixedRateLimitDownloadRequests = 0;
    fetchHandler = async () => {
      mixedRateLimitDownloadRequests += 1;
      return { ok: true, status: 200, buffer: async () => Buffer.from('must not download') };
    };
    nextFigmaScanResult = figmaRateLimitedScanResult(100, [asset]);
    nextFigmaScanResult.scopeEntries.unshift(successfulScopeEntries[0]);
    nextFigmaScanResult.candidateDiagnostics.fileFetchStatusCounts.success = 1;
    nextFigmaScanResult.candidateDiagnostics.assetResultCounts.withAssets = 1;
    const usageBeforeRateLimit = fakeStoreInstance.get('usage.packagesThisMonth');
    const callsBeforeRateLimit = figmaScanInvocationCount;
    const rateLimitedRetry = await callIpc('projects:pre-package-scan', project.id);
    assert.match(rateLimitedRetry.error, /could not securely retrieve all Figma assets/i);
    assert.equal(figmaScanInvocationCount, callsBeforeRateLimit + 1);
    assert.equal(mixedRateLimitDownloadRequests, 0, 'mixed package scan must discard partial assets before download');
    const projectDuringCooldown = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.ok(projectDuringCooldown.figmaSession.rateLimitRetryAt > Date.now());

    const callsBeforeCooldownRetry = figmaScanInvocationCount;
    const cooldownRetry = await callIpc('projects:pre-package-scan', project.id);
    assert.match(cooldownRetry.error, /could not securely retrieve all Figma assets/i);
    assert.equal(figmaScanInvocationCount, callsBeforeCooldownRetry, 'active cooldown should prevent another package-time API scan');
    const stillBlocked = await callIpc('projects:package', project.id, outputDir);
    assert.match(stillBlocked.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(outputDir), false);
    assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBeforeRateLimit);

    await new Promise(resolve => originalSetTimeout(resolve, 120));

    nextFigmaScanResult = figmaScanResult([], [{
      ...successfulScopeEntries[0],
      assetFetchStatus: 'failed',
    }]);
    nextFigmaScanResult.errors = ['Figma asset recovery failed.'];
    const assetRecoveryRetry = await callIpc('projects:pre-package-scan', project.id);
    assert.match(assetRecoveryRetry.error, /could not securely retrieve all Figma assets/i);
    const assetRecoveryBlocked = await callIpc('projects:package', project.id, outputDir);
    assert.match(assetRecoveryBlocked.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(outputDir), false);

    nextFigmaScanResult = figmaScanResult([asset], successfulScopeEntries);
    setFigmaDownloadResponse('recovered asset');
    const retryScan = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(retryScan.error, undefined);
    const recoveredProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(recoveredProject.figmaSession.rateLimitRetryAt, undefined);
    assert.equal(recoveredProject.figmaSession.warnings.some(warning => /rate limiting/i.test(warning)), false);
    assert.equal(Number.isSafeInteger(recoveredProject.figmaAssetBaselineEstablishedAt), true);
    assert.equal(recoveredProject.figmaAssetBaselinePendingAt, undefined);
    assert.equal(
      recoveredProject.files.find(file => file.figmaAssetIdentity === asset.imageRef).assetOrigin,
      'added'
    );

    const packaged = await callIpc('projects:package', project.id, outputDir);
    assert.equal(packaged.success, true);
    assert.equal(packaged.copiedCount, 1);
    assert.equal(
      fs.readFileSync(path.join(packageFolder(outputDir, 'Figma Download Block'), 'PNG', 'Oversized.png'), 'utf8'),
      'recovered asset'
    );

    const laterAsset = { ...asset, nodeId: 'node-later', imageRef: 'img-later', name: 'Later Asset' };
    nextFigmaScanResult = figmaScanResult([asset, laterAsset], successfulScopeEntries);
    setFigmaDownloadResponse('later asset');
    const laterScan = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(laterScan.error, undefined);
    const afterLaterScan = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(afterLaterScan.files.find(file => file.figmaAssetIdentity === asset.imageRef).assetOrigin, 'added');
    assert.equal(afterLaterScan.files.find(file => file.figmaAssetIdentity === laterAsset.imageRef).assetOrigin, 'added');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('pre-package scan stops real Figma API requests after a metadata rate limit', async () => {
  const project = await createLinkedFigmaProject('Figma Package Request Latch');
  const apiRequests = [];
  const usageBefore = fakeStoreInstance.get('usage.packagesThisMonth');
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async (rawUrl) => {
    const url = new URL(rawUrl);
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(429, {}, { 'retry-after': '75' });
    }
    throw new Error(`Unexpected Figma API request after rate limit: ${endpoint}`);
  };

  const result = await callIpc('projects:pre-package-scan', project.id);

  assert.match(result.error, /could not securely retrieve all Figma assets/i);
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta']);
  assert.equal(fakeStoreInstance.get('usage.packagesThisMonth'), usageBefore);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
});

test('pre-package recovery requires one successful candidate for every tracked Figma link', async () => {
  const project = await createLinkedFigmaProject('Figma Multi-Link Recovery');
  const projects = fakeStoreInstance.get('projects');
  const storedProject = projects.find(item => item.id === project.id);
  const secondLocator = JSON.parse(JSON.stringify(storedProject.figmaTrackedFiles[0]));
  secondLocator.key = 'FIG33';
  secondLocator.candidateKeys = ['FIG33'];
  secondLocator.candidateKeyDetails = [{ key: 'FIG33', source: 'direct-route' }];
  secondLocator.requestedPageId = '2:2';
  secondLocator.requestedNodeId = null;
  storedProject.figmaTrackedFiles.push(secondLocator);
  storedProject.figmaSession = null;
  fakeStoreInstance.set('projects', projects);

  const successfulScope = (fileKey, pageId) => ({
    fileKey,
    primaryKey: fileKey,
    fileName: `Tracked ${fileKey}`,
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: pageId,
    lockedPageName: `Page ${pageId}`,
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  });

  nextFigmaScanResult = figmaScanResult([], [successfulScope('FIG22', '1:1')]);
  const incompleteScan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(incompleteScan.error, /could not securely retrieve all Figma assets/i);
  const incompleteProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
  // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
  assert.equal(incompleteProject.figmaAssetBaselinePendingAt, undefined);
  assert.equal(incompleteProject.figmaAssetBaselineEstablishedAt, undefined);

  nextFigmaScanResult = figmaScanResult([], [
    successfulScope('FIG22', '1:1'),
    successfulScope('FIG33', '2:2'),
  ]);
  const completeScan = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(completeScan.error, undefined);
  const completeProject = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(Number.isSafeInteger(completeProject.figmaAssetBaselineEstablishedAt), true);
  assert.equal(completeProject.figmaAssetBaselinePendingAt, undefined);
});

test('pre-package scan keeps the Figma transfer block when asset ingestion is incomplete', async () => {
  const project = await createLinkedFigmaProject('Figma Incomplete Package Ingestion');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/asset-without-file-key.png',
    name: 'Missing File Key',
    format: 'png',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
  }]);

  const scan = await callIpc('projects:pre-package-scan', project.id);
  assert.match(scan.error, /could not securely retrieve all Figma assets/i);
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-incomplete-ingestion-'));
  fs.rmSync(outputDir, { recursive: true, force: true });
  const packaged = await callIpc('projects:package', project.id, outputDir);
  assert.match(packaged.error, /could not securely retrieve all Figma assets/i);
  assert.equal(fs.existsSync(outputDir), false);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
  // PR #385 (run 348): a first import that fails or is superseded is discarded whole; it writes no
  // pending lock (c5d9eab's lock came from the read itself).  The baseline stays unestablished.
  assert.equal(fresh.figmaAssetBaselinePendingAt, undefined);
  assert.equal(fresh.figmaAssetBaselineEstablishedAt, undefined);
});

test('Figma asset cache directories and downloaded files are owner-only where supported', async () => {
  const crateDir = path.join(TEST_HOME, '.crate');
  const assetsDir = path.join(crateDir, 'figma-assets');
  fs.mkdirSync(assetsDir, { recursive: true, mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(crateDir, 0o755);
    fs.chmodSync(assetsDir, 0o755);
  }

  const project = await createLinkedFigmaProject('Figma Private Asset Cache');
  establishEmptyFigmaBaseline(project.id);
  const assetBytes = 'private figma cache bytes';
  setFigmaDownloadResponse(assetBytes);
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/private-cache.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-private-cache',
    imageRef: 'img-private-cache',
    name: 'Private Cache',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const { output } = await captureConsole(async () => {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => item.files.length === 1, 'Figma asset should be cached');
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const file = fresh.files[0];
  const projectDir = path.dirname(file.path);

  assert.equal(fs.readFileSync(file.path, 'utf8'), assetBytes);
  if (process.platform !== 'win32') {
    assert.equal(modeOf(crateDir), 0o700);
    assert.equal(modeOf(assetsDir), 0o700);
    assert.equal(modeOf(projectDir), 0o700);
    assert.equal(modeOf(file.path), 0o600);
  }

  for (const forbidden of [assetBytes, file.path, projectDir, assetsDir, crateDir]) {
    assert.equal(output.includes(forbidden), false, `log output should not include ${forbidden}`);
  }
});

test('Figma asset caching fails closed when owner-only permissions cannot be verified', async () => {
  if (process.platform === 'win32') return;

  const project = await createLinkedFigmaProject('Figma Cache Permission Failure');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('permission failure figma bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/permission-failure.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-permission-failure',
    imageRef: 'img-permission-failure',
    name: 'Permission Failure',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const originalFchmod = fs.fchmodSync;
  fs.fchmodSync = (fd, mode) => {
    if (fs.fstatSync(fd).isFile() && mode === 0o600) {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalFchmod.call(fs, fd, mode);
  };
  try {
    const { output } = await captureConsole(() => callIpc('figma:scan-project', project.id));
    const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
    assert.equal(fresh.files.some(file => file.source === 'figma-auto'), false);
    const cacheDir = projectCacheDir('figma-assets', project.id);
    assert.deepEqual(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [], [], 'failed cache write must leave no asset bytes');
    assert.equal(output.includes(TEST_HOME), false);
    assert.equal(output.includes('SHOULD_NOT_APPEAR_TOKEN'), false);
  } finally {
    fs.fchmodSync = originalFchmod;
  }
});

test('active Figma scan finalizer does not traverse project cache categories', async () => {
  const project = await createLinkedFigmaProject('Active Figma Finalizer');
  nextFigmaScanResult = figmaScanResult([]);
  const originalOpendir = fs.promises.opendir;
  const categoryPaths = new Set(
    ['figma-assets', 'presentation-assets'].map(category => path.resolve(TEST_HOME, '.crate', category))
  );
  let categoryTraversals = 0;
  fs.promises.opendir = async (targetPath, ...args) => {
    if (categoryPaths.has(path.resolve(targetPath))) categoryTraversals += 1;
    return originalOpendir.call(fs.promises, targetPath, ...args);
  };
  try {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(categoryTraversals, 0, 'an active-project finalizer should not schedule a cache sweep');
  } finally {
    fs.promises.opendir = originalOpendir;
  }
});

test('Figma asset cache rejects symlinked cache root without leaking target path', async () => {
  if (process.platform === 'win32') return;

  const crateDir = path.join(TEST_HOME, '.crate');
  const symlinkTarget = path.join(TEST_HOME, 'SHOULD_NOT_APPEAR_FIGMA_ROOT_TARGET');
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.symlinkSync(symlinkTarget, crateDir, 'dir');

  const project = await createLinkedFigmaProject('Figma Symlink Root Cache');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('figma symlink root bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/symlink-root.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-symlink-root',
    imageRef: 'img-symlink-root',
    name: 'Symlink Root',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const { output } = await captureConsole(async () => {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
  assert.deepEqual(fs.readdirSync(symlinkTarget), []);
  assert.equal(output.includes(symlinkTarget), false);
  assert.equal(output.includes('SHOULD_NOT_APPEAR_FIGMA_ROOT_TARGET'), false);
});

test('Figma asset cache rejects symlinked category directory without leaking target path', async () => {
  if (process.platform === 'win32') return;

  const crateDir = path.join(TEST_HOME, '.crate');
  const assetsDir = path.join(crateDir, 'figma-assets');
  const symlinkTarget = path.join(TEST_HOME, 'SHOULD_NOT_APPEAR_FIGMA_CATEGORY_TARGET');
  fs.mkdirSync(crateDir, { recursive: true });
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.symlinkSync(symlinkTarget, assetsDir, 'dir');

  const project = await createLinkedFigmaProject('Figma Symlink Category Cache');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('figma symlink category bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/symlink-category.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-symlink-category',
    imageRef: 'img-symlink-category',
    name: 'Symlink Category',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const { output } = await captureConsole(async () => {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
  assert.deepEqual(fs.readdirSync(symlinkTarget), []);
  assert.equal(output.includes(symlinkTarget), false);
  assert.equal(output.includes('SHOULD_NOT_APPEAR_FIGMA_CATEGORY_TARGET'), false);
});

test('Figma asset cache rejects symlinked project directory without leaking target path', async () => {
  if (process.platform === 'win32') return;

  const project = await createLinkedFigmaProject('Figma Symlink Project Cache');
  const assetsDir = path.join(TEST_HOME, '.crate', 'figma-assets');
  const projectDir = path.join(assetsDir, project.id);
  const symlinkTarget = path.join(TEST_HOME, 'SHOULD_NOT_APPEAR_FIGMA_PROJECT_TARGET');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.symlinkSync(symlinkTarget, projectDir, 'dir');

  setFigmaDownloadResponse('figma symlink project bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/symlink-project.png?token=SHOULD_NOT_APPEAR_TOKEN',
    nodeId: 'node-symlink-project',
    imageRef: 'img-symlink-project',
    name: 'Symlink Project',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  const { output } = await captureConsole(async () => {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
  assert.deepEqual(fs.readdirSync(symlinkTarget), []);
  assert.equal(output.includes(symlinkTarget), false);
  assert.equal(output.includes('SHOULD_NOT_APPEAR_FIGMA_PROJECT_TARGET'), false);
  fs.unlinkSync(projectDir);
});

test('Figma asset format extensions are allowlisted and stay inside the cache directory', async () => {
  const project = await createLinkedFigmaProject('Figma Format Sanitization');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('format asset bytes');
  nextFigmaScanResult = figmaScanResult([
    {
      url: 'https://cdn.figma.example/safe.webp',
      nodeId: 'node-safe-format',
      imageRef: 'img-safe-format',
      name: 'Safe Format',
      format: 'webp',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    },
    {
      url: 'https://cdn.figma.example/unsafe.png',
      nodeId: 'node-unsafe-format',
      imageRef: 'img-unsafe-format',
      name: 'Unsafe Format',
      format: '../../outside',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    },
  ]);

  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const fresh = await waitForProject(project.id, item => item.files.length === 2, 'Both Figma assets should be cached');
  const projectDir = path.join(TEST_HOME, '.crate', 'figma-assets', project.id);
  const safeFile = fresh.files.find(file => file.name === 'Safe Format.webp');
  const unsafeFile = fresh.files.find(file => file.name === 'Unsafe Format.png');

  assert.ok(safeFile, 'safe webp asset should keep its extension');
  assert.equal(safeFile.ext, '.webp');
  assert.ok(unsafeFile, 'unsafe extension should fall back to png');
  assert.equal(unsafeFile.ext, '.png');
  assert.equal(path.dirname(unsafeFile.path), projectDir);
  const relativeUnsafePath = path.relative(projectDir, unsafeFile.path);
  assert.equal(relativeUnsafePath.startsWith('..'), false);
  assert.equal(path.isAbsolute(relativeUnsafePath), false);
  assert.equal(fs.existsSync(path.join(TEST_HOME, '.crate', 'outside')), false);
});

test('main-process Figma logs redact tracked URLs, signed URLs, and local asset paths', async () => {
  const sensitiveFigmaUrl = 'https://www.figma.com/file/FIGLOG/Secret-File?page-id=1%3A1&token=SHOULD_NOT_APPEAR_TOKEN&Authorization=Bearer%20SHOULD_NOT_APPEAR_AUTH&cookie=session%3DSHOULD_NOT_APPEAR_COOKIE';
  const sensitiveCdnUrl = 'https://cdn.figma.example/signed/SHOULD_NOT_APPEAR_URL?token=SHOULD_NOT_APPEAR_TOKEN&Authorization=Bearer%20SHOULD_NOT_APPEAR_AUTH&cookie=session%3DSHOULD_NOT_APPEAR_COOKIE';
  const compoundCookieValue = 'opaqueRefreshValue123';
  const jsonCookieValue = 'opaqueJsonValue456';
  const jsonAuthorizationValue = 'opaqueAuthValue789';
  const project = await callIpc(
    'projects:create',
    'Figma Main Log Privacy',
    'branding',
    'current-page',
    sensitiveFigmaUrl
  );
  storedFigmaToken = 'test-token';
  const assetBytes = 'log privacy asset bytes';
  setFigmaDownloadResponse(assetBytes);
  nextFigmaScanResult = figmaScanResult([{
    url: sensitiveCdnUrl,
    nodeId: 'node-log-privacy',
    imageRef: 'img-log-privacy',
    name: 'Log Privacy Asset',
    format: 'png',
    figmaFileKey: 'FIGLOG',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }], [{
    fileKey: 'FIGLOG',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
  }]);
  nextFigmaScanResult.errors = [
    `scan failed ${sensitiveFigmaUrl} ${sensitiveCdnUrl} Authorization: Bearer OPAQUE_CREDENTIAL_VALUE cookie=SHOULD_NOT_APPEAR_COOKIE /Users/designer/private/log-asset.png`,
    '{"Authorization":"Bearer OPAQUE_JSON_CREDENTIAL","cookie":"OPAQUE_JSON_COOKIE"}',
    `Cookie: sid=one; refresh=${compoundCookieValue}; region=us-east`,
    `{"cookie":"${jsonCookieValue}","Authorization":"Bearer ${jsonAuthorizationValue}"}`,
  ];

  const { output } = await captureConsole(async () => {
    const scan = await callIpc('figma:scan-project', project.id);
    assert.equal(scan.success, true);
    await waitForProject(project.id, item => item.files.length === 1, 'Figma asset should be added for log privacy test');

    nextFigmaScanResult = figmaScanResult([], []);
    nextFigmaScanResult.errors = [
      `pre-package failed ${sensitiveFigmaUrl} ${sensitiveCdnUrl} Bearer SHOULD_NOT_APPEAR_AUTH cookie=SHOULD_NOT_APPEAR_COOKIE`,
    ];
    const prePackage = await callIpc('projects:pre-package-scan', project.id);
    assert.ok(prePackage && Array.isArray(prePackage.files));
  });

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const localAssetPath = fresh.files[0].path;

  assert.match(output, /scan config \(live-initial\)/);
  assert.match(output, /scan config \(pre-package\)/);
  assert.match(output, /trackedFileCount=1/);
  assert.match(output, /"keyPresent":true/);
  // Phase 2C: first import stages deferred logical rows with zero CDN downloads.
  assert.match(output, /import stage \(first-import\): added=1 items=1/);
  assert.match(output, /import release \(first-import\): rows=1 /);
  assert.match(output, /\[redacted-url\]/);
  assert.doesNotMatch(output, /FIGLOG/);
  assert.doesNotMatch(
    output,
    /(?:page-id|pageId|page_id|node-id|nodeId|node_id|lockedPageId|requestedPageId|figmaPageId)[^\n]{0,120}1:1/,
    'log output should not include raw Figma scope IDs in page or node contexts'
  );

  for (const forbidden of [
    sensitiveFigmaUrl,
    sensitiveCdnUrl,
    'figma.com',
    'cdn.figma.example',
    'rawTrackedFiles',
    'Secret-File',
    'page-id',
    '1%3A1',
    '"1:1"',
    'SHOULD_NOT_APPEAR',
    'OPAQUE_CREDENTIAL_VALUE',
    'OPAQUE_JSON_CREDENTIAL',
    'OPAQUE_JSON_COOKIE',
    compoundCookieValue,
    jsonCookieValue,
    jsonAuthorizationValue,
    'Authorization',
    'Bearer',
    'cookie',
    storedFigmaToken,
    assetBytes,
    ...(localAssetPath ? [localAssetPath, path.dirname(localAssetPath)] : []),
    TEST_HOME,
    '/Users/designer/private/log-asset.png',
  ]) {
    assert.equal(output.includes(forbidden), false, `log output should not include ${forbidden}`);
  }
});

test('Figma scan failures are sanitized before renderer IPC', async () => {
  const sensitiveUrl = 'https://api.figma.com/v1/files/PRIVATEFILE?token=SHOULD_NOT_REACH_RENDERER';
  const opaqueCredential = 'OPAQUE_RENDERER_ACCESS_VALUE';
  const privatePath = '/users/designer/private/client/file.fig';
  const temporaryPath = '/TMP/crate-private/client/file.fig';
  const privateTemporaryPath = '/PRIVATE/TMP/crate-private/client/file.fig';
  const spacedPrivateTemporaryPath = '/private/TmP/neutral client/file.fig';
  const project = await callIpc(
    'projects:create',
    'Figma Renderer Error Privacy',
    'branding',
    'current-page',
    'https://www.figma.com/file/RENDER44/Renderer-Privacy?page-id=1%3A1'
  );
  storedFigmaToken = 'test-token';
  nextFigmaScanError = new Error(
    `request failed ${sensitiveUrl} {"accessToken":"${opaqueCredential}"} ${privatePath} ${temporaryPath} ${privateTemporaryPath} ${spacedPrivateTemporaryPath} while scanning project.`
  );

  const activate = electronAppHandlers.get('activate');
  assert.equal(typeof activate, 'function');
  activate();
  rendererMessages.length = 0;

  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, true);
  const scanError = rendererMessages.find(message => message.channel === 'figma:scan-error');
  assert.ok(scanError, 'renderer should receive a sanitized scan-error event');

  const rendererText = JSON.stringify(scanError.data);
  assert.match(rendererText, /redacted/);
  assert.equal(rendererText.includes(sensitiveUrl), false);
  assert.equal(rendererText.includes('api.figma.com'), false);
  assert.equal(rendererText.includes(opaqueCredential), false);
  assert.equal(rendererText.includes('accessToken'), false);
  assert.equal(rendererText.includes(privatePath), false);
  assert.equal(rendererText.includes(temporaryPath), false);
  assert.equal(rendererText.includes(privateTemporaryPath), false);
  assert.equal(rendererText.includes(spacedPrivateTemporaryPath), false);
  assert.equal(rendererText.includes('neutral client/file.fig'), false);
  assert.equal(rendererText.includes('client/file.fig'), false);
});

test('Duplicate Figma asset scans do not duplicate files or provenance edges', async () => {
  const project = await createLinkedFigmaProject('Figma Provenance Duplicate');
  establishEmptyFigmaBaseline(project.id);
  setFigmaDownloadResponse('duplicate image bytes');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/duplicate.png',
    nodeId: 'node-duplicate',
    imageRef: 'img-duplicate',
    name: 'Duplicate Image',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);

  const fresh = await waitForProject(project.id, item => item.files.length === 1, 'Duplicate scan should keep one file');
  assert.equal(fresh.files.length, 1);
  assert.equal(getProvenanceEdges(fresh, EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE).length, 1);
});

test('Figma download failure or duplicate skip does not create materialization provenance', async () => {
  const project = await createLinkedFigmaProject('Figma Provenance Download Failure');
  establishEmptyFigmaBaseline(project.id);
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/fail.png',
    nodeId: 'node-fail',
    imageRef: 'img-fail',
    name: 'Fail Image',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.files.length, 0);
  assert.equal(getProvenanceNodes(fresh, NODE_TYPES.CLOUD_DOCUMENT).length, 0);
  assert.equal(getProvenanceNodes(fresh, NODE_TYPES.EMBEDDED_RESOURCE).length, 0);
  assert.equal(getProvenanceEdges(fresh, EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE).length, 0);
});

test('Figma provenance failure does not block asset capture', async () => {
  const project = await createLinkedFigmaProject('Figma Provenance Failure');
  establishEmptyFigmaBaseline(project.id);
  const freshBefore = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  freshBefore.provenance.nodes = new Proxy({}, {
    set() {
      throw new Error('forced Figma provenance failure');
    },
  });
  setFigmaDownloadResponse('capture survives provenance failure');
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/failure.png',
    nodeId: 'node-failure',
    imageRef: 'img-failure',
    name: 'Failure Image',
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  }]);

  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);

  const fresh = await waitForProject(project.id, item => item.files.length === 1, 'Figma asset capture should survive provenance failure');
  assert.equal(fresh.files[0].source, 'figma-auto');
  assert.equal(fs.readFileSync(fresh.files[0].path, 'utf8'), 'capture survives provenance failure');
});

test('Package manifest includes Figma graph only for packaged scoped assets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-manifest-'));
  try {
    const project = await createLinkedFigmaProject('Figma Manifest Scope');
    const outputDir = path.join(tmpRoot, 'out');
    setFigmaDownloadResponse('manifest asset bytes');
    nextFigmaScanResult = figmaScanResult([
      {
        url: 'https://cdn.figma.example/in-scope.png?token=SHOULD_NOT_APPEAR_TOKEN',
        nodeId: 'node-in-scope',
        imageRef: 'img-in-scope',
        name: 'In Scope',
        format: 'png',
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/out-of-scope.png?token=SHOULD_NOT_APPEAR_TOKEN',
        nodeId: 'node-out-of-scope',
        imageRef: 'img-out-of-scope',
        name: 'Out Of Scope',
        format: 'png',
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '2:2',
        figmaPageName: 'Page Two',
      },
    ], [{
      fileKey: 'FIG22',
      fileName: 'Brand Cloud',
      scopeMode: 'current-page',
      lockStatus: 'locked',
      lockedPageId: '1:1',
      lockedPageName: 'Page One',
      warning: null,
      fileFetchStatus: 'success',
      assetFetchStatus: 'success',
    }]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    const scanned = await waitForProject(project.id, item => item.files.length === 2, 'Both Figma assets should enter the ledger');
    assert.equal(scanned.files.filter(file => file.source === 'figma-auto').length, 2);

    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    await callIpc('settings:update', 'includeDiagnosticReport', true);
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    assert.equal(result.embeddedCount, 0);
    assert.equal(result.totalFiles, 1);
    assert.deepEqual(result.errors, []);

    const manifest = readManifest(outputDir, 'Figma Manifest Scope');
    assert.equal(fs.existsSync(rootManifestPath(outputDir, 'Figma Manifest Scope')), false);
    assert.equal(manifest.edges.filter(edge => edge.relationType === EDGE_TYPES.PACKAGE_INCLUDES_FILE).length, 1);
    assert.equal(manifest.edges.filter(edge => edge.relationType === EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE).length, 1);
    assert.equal(manifest.nodes.filter(node => node.type === NODE_TYPES.CLOUD_DOCUMENT).length, 1);
    assert.equal(manifest.nodes.filter(node => node.type === NODE_TYPES.EMBEDDED_RESOURCE).length, 1);
    assert.equal(manifest.nodes.every(node => Object.keys(node).sort().join(',') === 'id,type'), true);

    const manifestText = JSON.stringify(manifest);
    assert.equal(manifestText.includes('FIG22'), false);
    assert.doesNotMatch(manifestText, /(?:^|[^0-9])1:1(?:[^0-9]|$)/);
    assert.equal(manifestText.includes('img-in-scope'), false);
    assert.equal(manifestText.includes('img-out-of-scope'), false);
    assert.equal(manifestText.includes('Out Of Scope'), false);
    assert.equal(manifestText.includes('SHOULD_NOT_APPEAR_TOKEN'), false);
    assert.equal(manifestText.includes('cdn.figma.example'), false);
    assert.equal(manifestText.includes('/usr/sbin/lsof'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('account gate blocks all product IPC while preserving existing local data', async () => {
  const project = await callIpc('projects:create', 'Account gate preserved project');
  const before = JSON.stringify(fakeStoreInstance.data);
  testAccountSession.invalidate();
  testAccountSession.accessToken = null;
  testAccountSession.publish('signed_out', '', null);
  try {
    for (const channel of ipcHandlers.keys()) {
      if (!channel.startsWith('account:')) await assert.rejects(callIpcRaw(channel), /Sign in to Crate/, channel);
    }
    assert.equal(JSON.stringify(fakeStoreInstance.data), before);
  } finally { restoreTestAccount(); }
  assert.ok((await callIpc('projects:get-all')).some(item => item.id === project.id));
});

test('account switch fences a delayed project creation before persistence', async () => {
  let finish;
  nextFigmaLinkValidation = () => new Promise(resolve => { finish = resolve; });
  const before = JSON.stringify(fakeStoreInstance.data.projects);
  const operation = callIpc('projects:create', 'Must not persist after account switch', 'branding', 'current-page', 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1');
  const rejected = assert.rejects(operation, /Sign in to Crate/);
  await waitForCondition(() => typeof finish === 'function', 'preflight should start');
  testAccountSession.invalidate();
  testAccountSession.publish('signed_out', '', null);
  restoreTestAccount();
  finish({valid:true,scope:{scopeMode:'current-page',lockStatus:'locked',lockedPageId:'1:1',lockedPageName:'Verified Page',statusReason:null}});
  await rejected;
  assert.equal(JSON.stringify(fakeStoreInstance.data.projects), before);
});

test('account sign-out prevents a delayed Quick Package from publishing its staged files', async () => {
  const previous = STUBS.get('./parsers/index.js');
  const desktop = path.join(TEST_HOME, 'Desktop');
  fs.mkdirSync(desktop, {recursive:true});
  const before = fs.readdirSync(desktop).sort();
  let finish;
  setStub('./parsers/index.js', () => ({ packageMasterFile: async (source, directory) => {
    const copied = path.join(directory, 'Synthetic.ai');
    fs.writeFileSync(copied, 'synthetic-only');
    await new Promise(resolve => { finish = resolve; });
    return {masterFile:source,assetsFound:0,assetsCopied:0,assetsMissing:[],files:[{original:source,copied,source:'master'}]};
  }}));
  try {
    const operation = callIpc('v2:package-file', path.join(TEST_HOME, 'Synthetic.ai'));
    const rejected = assert.rejects(operation, /Sign in to Crate/);
    await waitForCondition(() => typeof finish === 'function', 'Quick Package should enter private staging');
    testAccountSession.invalidate(); testAccountSession.accessToken = null;
    testAccountSession.publish('signed_out', '', null);
    finish(); await rejected;
    assert.deepEqual(fs.readdirSync(desktop).sort(), before);
    assert.equal(fs.readdirSync(TEST_HOME).some(name => name.startsWith('.crate-package-staging-')), false);
  } finally {
    if (previous) STUBS.set('./parsers/index.js', previous); else STUBS.delete('./parsers/index.js');
    restoreTestAccount();
  }
});


test('Existing Assets native notice is once-only, private, background-only and click never decides', async () => {
  const prior = { ...fakeStoreInstance.data.settings };
  nativeNotificationsSupported = true;
  mainWindowVisible = false;
  fakeStoreInstance.data.settings.notifications = true;
  delete fakeStoreInstance.data.settings.existingAssetsNotifications;
  const before = nativeNotifications.length;
  const shows = mainWindowShowCount;
  try {
    assert.equal((await callIpc('settings:get')).existingAssetsNotifications, true);
    storedFigmaToken = null;
    const project = await createLinkedFigmaProject('Private project label');
    setFigmaDownloadResponse('synthetic notification asset');
    nextFigmaScanResult = existingDecisionSnapshot(2);
    await callIpc('figma:scan-project', project.id);
    assert.equal(nativeNotifications.length, before + 1);
    assert.equal(mainWindowShowCount, shows, 'arrival cannot foreground Crate');
    const notification = nativeNotifications.at(-1);
    assert.equal(notification.shown, 1);
    assert.equal(notification.options.title, 'Crate — Existing assets found');
    assert.equal(notification.options.body, 'Choose whether to include or exclude existing assets. Click to review in Crate.');
    assert.doesNotMatch(JSON.stringify(notification.options), /Private project|FIG22|Initial 0|https:/);
    nextFigmaScanResult = existingDecisionSnapshot(3);
    await callIpc('figma:scan-project', project.id);
    assert.equal(nativeNotifications.length, before + 1, 'polling and later assets cannot repeat the notice');
    const current = (await callIpc('projects:get-all')).find(p => p.id === project.id);
    const decision = JSON.stringify([current.assetBaseline, current.excludedAssetKeys]);
    const clicksBefore = rendererMessages.filter(m => m.channel === 'existing-assets:review').length;
    notification.emit('click');
    ipcEventHandlers.get('startup:renderer-startup-data-complete')({sender:existingRendererWindow.webContents,senderFrame:trustedRendererMainFrame});
    assert.equal(rendererMessages.filter(m => m.channel === 'existing-assets:review').length, clicksBefore + 1);
    assert.deepEqual(rendererMessages.filter(m => m.channel === 'existing-assets:review').at(-1).data,
      {projectId:project.id, establishedAt:current.assetBaseline.establishedAt});
    notification.emit('click');
    assert.equal(rendererMessages.filter(m => m.channel === 'existing-assets:review').length, clicksBefore + 1);
    const after = (await callIpc('projects:get-all')).find(p => p.id === project.id);
    assert.equal(JSON.stringify([after.assetBaseline, after.excludedAssetKeys]), decision);
    assert.equal(after.files.find(f => f.figmaAssetIdentity === 'initial-2').assetOrigin, 'added');
    assert.equal((await callIpcRaw('projects:prepare-package-review', project.id)).error, 'asset_baseline_decision_required');
    await callIpc('projects:set-existing-assets-decision', project.id, 'skip');
    assert.equal(notification.closed, true);
  } finally { fakeStoreInstance.data.settings = prior; nativeNotificationsSupported = false; mainWindowVisible = true; }
});

test('Existing Assets notification settings default on, persist off, and obey global and OS gates', async () => {
  const prior = { ...fakeStoreInstance.data.settings };
  try {
    assert.equal(fakeStoreOptions.defaults.settings.existingAssetsNotifications, true);
    delete fakeStoreInstance.data.settings.existingAssetsNotifications;
    assert.equal((await callIpc('settings:get')).existingAssetsNotifications, true);
    await callIpc('settings:update', 'existingAssetsNotifications', false);
    reloadDecisionTestStore();
    assert.equal((await callIpc('settings:get')).existingAssetsNotifications, false);
    await callIpc('settings:update', 'existingAssetsNotifications', 'invalid');
    assert.equal((await callIpc('settings:get')).existingAssetsNotifications, false);
    for (const gate of ['type-off', 'global-off', 'unsupported', 'foreground']) {
      fakeStoreInstance.data.settings.notifications = gate !== 'global-off';
      fakeStoreInstance.data.settings.existingAssetsNotifications = gate !== 'type-off';
      nativeNotificationsSupported = gate !== 'unsupported';
      mainWindowVisible = gate === 'foreground';
      storedFigmaToken = null;
      const project = await createLinkedFigmaProject(`Suppressed ${gate}`);
      const before = nativeNotifications.length;
      setFigmaDownloadResponse('synthetic'); nextFigmaScanResult = existingDecisionSnapshot(1);
      await callIpc('figma:scan-project', project.id);
      assert.equal(nativeNotifications.length, before, gate);
      assert.equal((await callIpc('projects:get-all')).find(p => p.id === project.id).assetBaseline.status, 'decision-required');
      await callIpc('projects:delete', project.id);
    }
  } finally { fakeStoreInstance.data.settings = prior; nativeNotificationsSupported = false; mainWindowVisible = true; }
});

test('Existing Assets stale notice clicks are rejected after resolution, deletion, preference off or account change', async () => {
  const prior = { ...fakeStoreInstance.data.settings };
  try {
    for (const boundary of ['resolved', 'deleted', 'paused', 'type-off', 'global-off', 'account']) {
      nativeNotificationsSupported = true; mainWindowVisible = false;
      fakeStoreInstance.data.settings.notifications = true;
      fakeStoreInstance.data.settings.existingAssetsNotifications = true;
      storedFigmaToken = null;
      const project = await createLinkedFigmaProject(`Stale ${boundary}`);
      setFigmaDownloadResponse('synthetic'); nextFigmaScanResult = existingDecisionSnapshot(1);
      const count = nativeNotifications.length;
      await callIpc('figma:scan-project', project.id);
      assert.equal(nativeNotifications.length, count + 1);
      const notification = nativeNotifications.at(-1);
      if (boundary === 'resolved') await callIpc('projects:set-existing-assets-decision', project.id, 'include');
      if (boundary === 'deleted') await callIpc('projects:delete', project.id);
      if (boundary === 'paused') await callIpc('projects:pause', project.id);
      if (boundary === 'type-off') await callIpc('settings:update', 'existingAssetsNotifications', false);
      if (boundary === 'global-off') await callIpc('settings:update', 'notifications', false);
      if (boundary === 'account') { testAccountSession.invalidate(); testAccountSession.publish('signed_out', '', null); }
      const before = rendererMessages.length, shows = mainWindowShowCount;
      notification.emit('click');
      assert.equal(rendererMessages.length, before, boundary);
      assert.equal(mainWindowShowCount, shows, boundary);
      if (boundary === 'account') restoreTestAccount();
      if (boundary !== 'deleted') await callIpc('projects:delete', project.id);
    }
  } finally { restoreTestAccount(); fakeStoreInstance.data.settings = prior; nativeNotificationsSupported = false; mainWindowVisible = true; }
});

test('turning off Existing Assets notices leaves package completion notifications enabled', async () => {
  const prior = { ...fakeStoreInstance.data.settings };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-notification-independence-'));
  try {
    nativeNotificationsSupported = true; mainWindowVisible = false;
    await callIpc('settings:update', 'notifications', true);
    await callIpc('settings:update', 'existingAssetsNotifications', false);
    storedFigmaToken = null;
    const project = await createLinkedFigmaProject('Synthetic Notice Independence');
    setFigmaDownloadResponse('synthetic'); nextFigmaScanResult = existingDecisionSnapshot(1);
    await callIpc('figma:scan-project', project.id);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    const before = nativeNotifications.length;
    const result = await callIpc('projects:package', project.id, path.join(tmpRoot, 'out'));
    assert.equal(result.success, true);
    assert.equal(nativeNotifications.length, before + 1);
    assert.equal(nativeNotifications.at(-1).options.title, 'Project Packaged!');
  } finally {
    fakeStoreInstance.data.settings = prior; nativeNotificationsSupported = false; mainWindowVisible = true;
    fs.rmSync(tmpRoot, {recursive:true,force:true});
  }
});

// ---------- PR-1 honest Figma status (end to end through main.js) ----------

function honestStatusScopeEntry(overrides = {}) {
  return {
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    fileName: 'Brand Cloud',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    statusReason: null,
    warning: null,
    fileFetchStatus: 'success',
    fileFetchFailureReason: null,
    assetFetchStatus: 'success',
    assetFetchFailureReason: null,
    ...overrides,
  };
}

async function scanWithScopeEntry(projectId, scopeEntry) {
  storedFigmaToken = 'test-token';
  nextFigmaScanResult = figmaScanResult([], [scopeEntry]);
  await callIpc('figma:scan-project', projectId);
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === projectId);
  const workspace = await callIpc('projects:get-asset-workspace', projectId);
  return { session: fresh.figmaSession, entry: fresh.figmaSession.trackedFiles[0], workspace };
}

async function createConnectedFigmaProject(name, scopeMode = 'current-page') {
  storedFigmaToken = 'test-token';
  const project = await callIpc(
    'projects:create',
    name,
    'branding',
    scopeMode,
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  // PR #385 (run 348): with a token, creating with a link starts the first
  // import (a link save); tests begin after it has ended.
  if (project && project.id) {
    await waitForCondition(() => !globalThis.__crateTestFigmaFirstImportRunning(project.id),
      'the creation\'s first import ended', 3000);
  }
  return project;
}

test('a failed scan clears an old page lock, and a clean scan clears an old warning', async () => {
  const project = await createConnectedFigmaProject('Figma Two Way Merge');
  const tooLargeWarning = 'This Figma file is too large for Crate to read right now. No Figma assets will be captured for this file in this session.';

  let state = await scanWithScopeEntry(project.id, honestStatusScopeEntry());
  assert.equal(state.entry.lockedPageName, 'Page One');
  assert.equal(state.workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');

  state = await scanWithScopeEntry(project.id, honestStatusScopeEntry({
    lockStatus: 'unresolved',
    lockedPageId: null,
    lockedPageName: null,
    statusReason: 'figma-current-page-file-fetch-failed',
    warning: tooLargeWarning,
    fileFetchStatus: 'failed',
    fileFetchFailureReason: 'response-too-large',
    assetFetchStatus: 'not-attempted',
  }));
  assert.equal(state.entry.lockStatus, 'unresolved');
  assert.equal(state.entry.lockedPageId, null, 'a failed scan must not keep the old page lock');
  assert.equal(state.entry.lockedPageName, null);
  assert.equal(state.entry.failureCategory, 'too-large');
  assert.equal(state.entry.fileFetchFailureReason, 'response-too-large');
  assert.equal(state.entry.warning, tooLargeWarning);
  assert.deepEqual(state.session.warnings, [tooLargeWarning]);
  assert.equal(state.workspace.trackedFigmaFiles[0].figmaScanStatus, 'blocked');
  assert.equal(JSON.stringify(state.workspace.trackedFigmaFiles).includes('FIG22'), false, 'the key stays opaque');

  state = await scanWithScopeEntry(project.id, honestStatusScopeEntry());
  assert.equal(state.entry.warning, null, 'a clean scan must clear the old warning');
  assert.equal(state.entry.failureCategory, null);
  assert.deepEqual(state.session.warnings, []);
  assert.equal(state.workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');
});

test('a read with missing images is Incomplete, categorized, and never Ready', async () => {
  const project = await createConnectedFigmaProject('Figma Incomplete Images');
  const warning = 'Crate read this Figma file, but Figma did not return every image in time. Do not package until a scan gets them all.';
  const state = await scanWithScopeEntry(project.id, honestStatusScopeEntry({
    assetFetchStatus: 'failed',
    assetFetchFailureReason: 'timeout',
    warning,
  }));
  assert.equal(state.entry.assetFetchStatus, 'failed');
  assert.equal(state.entry.failureCategory, 'figma-busy');
  assert.equal(state.entry.warning, warning);
  assert.equal(state.workspace.trackedFigmaFiles[0].figmaScanStatus, 'incomplete');
});

test('an Entire File read failure is visible and survives the persisted rebuild', async () => {
  const project = await createConnectedFigmaProject('Figma Entire File Too Large', 'entire-file');
  const warning = 'This Figma file is too large for Crate to read right now. No Figma assets from this file will be captured in this scan.';
  const state = await scanWithScopeEntry(project.id, honestStatusScopeEntry({
    scopeMode: 'entire-file',
    lockStatus: 'unresolved',
    lockedPageId: null,
    lockedPageName: null,
    warning,
    fileFetchStatus: 'failed',
    fileFetchFailureReason: 'response-too-large',
    assetFetchStatus: 'not-attempted',
  }));
  assert.equal(state.entry.failureCategory, 'too-large');
  assert.equal(state.entry.warning, warning);
  assert.deepEqual(state.session.warnings, [warning]);
  assert.equal(state.workspace.trackedFigmaFiles[0].figmaScanStatus, 'blocked');

  // Force the persisted-session rebuild to run again on the stored record.
  const projects = fakeStoreInstance.get('projects');
  const stored = projects.find(item => item.id === project.id);
  stored.figmaSession.trackedFiles[0].lockStatus = 'unresolved';
  stored.figmaSession.trackedFiles[0].note = 'force-rebuild';
  fakeStoreInstance.set('projects', projects);
  const rebuilt = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  const rebuiltEntry = rebuilt.figmaSession.trackedFiles[0];
  assert.equal(rebuiltEntry.note, undefined, 'the rebuild ran');
  assert.equal(rebuiltEntry.scopeMode, 'entire-file');
  assert.equal(rebuiltEntry.lockStatus, 'unresolved');
  assert.equal(rebuiltEntry.failureCategory, 'too-large');
  assert.equal(rebuiltEntry.warning, warning);
  assert.equal(rebuiltEntry.fileFetchStatus, 'failed');
  assert.equal(rebuiltEntry.fileFetchFailureReason, 'response-too-large');
  assert.deepEqual(rebuilt.figmaSession.warnings, [warning]);
});

// ---------- PR-2 change detection (end to end through main.js) ----------

async function fireFigmaPollTimerAndSettle(apiRequests) {
  // The poller starts after the project's first scan finishes.
  let pollers = [];
  for (let attempt = 0; attempt < 500; attempt++) {
    pollers = figmaSchedulerTimers();
    if (pollers.length > 0) break;
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.equal(pollers.length, 1, 'the shared Figma scheduler has a poll armed');
  const before = apiRequests.length;
  pollers[0].fn(...pollers[0].args);
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise(resolve => originalSetTimeout(resolve, 10));
    if (apiRequests.length > before) break;
  }
  await new Promise(resolve => originalSetTimeout(resolve, 40));
}

// #384 fix c3 (Neon/Fable Group B): route B r2 charges the shared request
// budget, and a simulated tick here fires with no time elapsed, so nothing
// refills it.  The tests below that fire ticks this way clear it explicitly
// before each tick (the existing product method), instead of moving a clock
// they were never written for.  Nothing else about the tick changes.
function resetFigmaRequestBudgetBeforeTick() {
  globalThis.__crateTestResetFigmaBudget();
}

test('an unchanged, completely read Figma file is polled with /meta only: no Tier 1, no /me', async () => {
  // An open file: even so, a timer only checks the version (route B r2).
  openFigmaTier1ForTests();
  const apiRequests = [];
  let lastTouchedAt = '2026-12-01T10:00:00Z';
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async (rawUrl) => {
    const url = new URL(rawUrl);
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: lastTouchedAt } });
    }
    if (endpoint === '/v1/files/FIG22') {
      // The document's own version differs from /meta's: only /meta's is compared.
      return figmaApiResponse(200, {
        version: '99',
        document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [] }] },
      });
    }
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  };
  const project = await createConnectedFigmaProject('Figma Change Detection');
  const scan = await callIpc('figma:scan-project', project.id);
  assert.equal(scan.success, true);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'Scan Now reads the document');

  apiRequests.length = 0;
  for (let poll = 0; poll < 10; poll++) await fireFigmaPollTimerAndSettle(apiRequests);
  assert.deepEqual([...new Set(apiRequests)], ['/v1/files/FIG22/meta'], '10 polls make only /meta requests');
  assert.equal(apiRequests.length, 10);
  let fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'locked', 'a skipped poll keeps the page lock');
  let workspace = await callIpc('projects:get-asset-workspace', project.id);
  assert.equal(workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');

  // The file changes right after a read.  Route B r2 (C1 rule 3; #384 fix
  // c1 MF-3): a timer never reads, even an open file; the row asks for Scan
  // Now.  The file was read before, so it shows as changed (R4 keeps
  // 'waiting' for a file with a completed read).
  lastTouchedAt = '2026-12-01T10:05:00Z';
  apiRequests.length = 0;
  await fireFigmaPollTimerAndSettle(apiRequests);
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta']);
  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].readDeferredReason, 'low-seat');
  assert.equal(fresh.figmaSession.trackedFiles[0].warning, 'Figma file updated. Use Scan Now in Settings to read it.');
  workspace = await callIpc('projects:get-asset-workspace', project.id);
  assert.equal(workspace.trackedFigmaFiles[0].figmaScanStatus, 'waiting');

  // Scan Now reads the changed file at once and clears the wait.
  apiRequests.length = 0;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta', '/v1/files/FIG22']);
  fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].readDeferredReason ?? null, null);
  workspace = await callIpc('projects:get-asset-workspace', project.id);
  assert.equal(workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');
});

test('replacing the Figma link purges stored scan state so the new link is read', async () => {
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async (rawUrl) => {
    const url = new URL(rawUrl);
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') {
      return figmaApiResponse(200, {
        version: '7',
        document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [] }] },
      });
    }
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  };
  const project = await createConnectedFigmaProject('Figma Link Purge');
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  apiRequests.length = 0;
  await fireFigmaPollTimerAndSettle(apiRequests);
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta'], 'stored state skips the read');

  const relinked = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace',
    url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1',
    scopeMode: 'current-page',
  });
  assert.equal(relinked.success, true);
  for (let attempt = 0; attempt < 100 && !apiRequests.includes('/v1/files/FIG22'); attempt++) {
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'the link change reads at once, without waiting for the poller');
});

// ---------- PR-1 review follow-ups ----------

test('added assets do not hide a scan whose images were incomplete', async () => {
  const project = await createConnectedFigmaProject('Figma Partial Images Stay Visible');
  setFigmaDownloadResponse('partial image bytes');
  const warning = 'Crate read this Figma file, but could not get every image from Figma. Do not package until a scan gets them all.';
  nextFigmaScanResult = {
    ...figmaScanResult([{
      url: 'https://cdn.figma.example/partial.png',
      nodeId: 'node-partial',
      imageRef: 'img-partial',
      name: 'Partial Image',
      format: 'png',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    }], [honestStatusScopeEntry({ assetFetchStatus: 'failed', assetFetchFailureReason: 'incomplete', warning })]),
    errors: ['Image-fill recovery did not return every tracked Figma asset.'],
    warnings: [warning],
  };
  rendererMessages.length = 0;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const complete = rendererMessages.filter(message => message.channel === 'figma:scan-complete').pop();
  assert.ok(complete, 'figma:scan-complete is sent');
  assert.equal(complete.data.addedCount, 1);
  assert.equal(complete.data.errors.length, 1, 'errors stay visible although an asset was added');
  assert.equal(complete.data.warning, warning);
});

test('an expired Entire File rate limit is not kept as a failure after a restart', async () => {
  const project = await createConnectedFigmaProject('Figma Entire File Cooldown Ends', 'entire-file');
  const projects = fakeStoreInstance.get('projects');
  const stored = projects.find(item => item.id === project.id);
  const rateLimitWarning = 'Figma is temporarily rate limiting this scan. Crate will retry after a cooldown; no Figma assets will be captured for this file in this session until Figma allows the request.';
  Object.assign(stored.figmaSession.trackedFiles[0], {
    lockStatus: 'unresolved',
    statusReason: 'figma-current-page-rate-limited',
    failureCategory: 'rate-limited',
    warning: rateLimitWarning,
  });
  stored.figmaSession.warnings = [rateLimitWarning];
  delete stored.figmaSession.rateLimitRetryAt;
  fakeStoreInstance.set('projects', projects);

  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].lockStatus, 'entire-file');
  assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory ?? null, null);
  assert.deepEqual(fresh.figmaSession.warnings, []);
});

// ---------- PR-2 correction round 1 (Neon B1, B2, N5) ----------

const EMPTY_PAGE_DOCUMENT = {
  version: '7',
  document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [] }] },
};

// PR-3b-3: a Current Page scan reads only the tracked page (?ids=<page>).
// The tests here are about other rules; they count the read of page 1:1 as
// the document read.  tests/figma-page-reads.test.js covers the page reads.
function figmaTestEndpoint(url) {
  const endpoint = `${url.pathname}${url.search}`;
  return endpoint === '/v1/files/FIG22?ids=1%3A1' ? '/v1/files/FIG22' : endpoint;
}

function recordingFetch(apiRequests, handler) {
  return async (rawUrl) => {
    const url = new URL(rawUrl);
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    return handler(endpoint);
  };
}

async function waitForRequest(apiRequests, endpoint) {
  for (let attempt = 0; attempt < 200 && !apiRequests.includes(endpoint); attempt++) {
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  return apiRequests.includes(endpoint);
}

test('a scan still running when Figma is disconnected writes no Figma state afterwards', async () => {
  const project = await createConnectedFigmaProject('Figma Disconnect Race');
  const apiRequests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  useRealFigmaAutoTrackScan = true;
  fetchHandler = recordingFetch(apiRequests, async (endpoint) => {
    if (endpoint === '/v1/files/FIG22/meta') return figmaApiResponse(404, {});
    if (endpoint === '/v1/files/FIG22?depth=1') {
      await gate;
      return figmaApiResponse(200, { name: 'Brand Cloud', version: '7', lastModified: '2026-12-01T10:00:00Z' });
    }
    if (endpoint === '/v1/files/FIG22') return figmaApiResponse(200, EMPTY_PAGE_DOCUMENT);
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
  const pending = callIpc('figma:scan-project', project.id);
  assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22?depth=1'), true);
  await callIpc('figma:disconnect');
  release();
  await pending;
  assert.equal(fakeStoreInstance.get('figmaRequestState') ?? null, null, 'no /meta memo written after disconnect');
  const fresh = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(fresh.figmaSession.trackedFiles[0].statusReason, 'figma-connection-invalid');
  assert.notEqual(fresh.figmaSession.trackedFiles[0].fileFetchStatus, 'success');
});

// PR-7 fix round 4 (Fable r4 L3, Z2): a connect by ANOTHER Figma identity
// purges the stored scan state, so that identity reads the file itself; the
// same identity reuses it (D3, tested below).
test('connecting another Figma identity purges stored scan state, so the file is read again', async () => {
  const project = await createConnectedFigmaProject('Figma Reconnect Purge');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = recordingFetch(apiRequests, async (endpoint) => {
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') return figmaApiResponse(200, EMPTY_PAGE_DOCUMENT);
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  apiRequests.length = 0;
  await fireFigmaPollTimerAndSettle(apiRequests);
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta'], 'stored state skips the read');

  await callIpc('figma:disconnect');
  apiRequests.length = 0;
  nextFigmaTokenVerification = { valid: true, identity: crypto.randomBytes(8).toString('hex') };
  const connected = await callIpc('figma:connect', 'figd_synthetic_test_token');
  assert.equal(connected.success, true);
  // Route B r2 (C1 rule 5, D-5; #384 fix c1 MF-3): the connect check and the
  // restarted poll send /meta only; the purge leaves nothing read, so the
  // row asks for Scan Now, and Scan Now is what reads the file.
  await waitForFigmaLinkChecksSettled();
  await fireFigmaPollTimerAndSettle(apiRequests);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'neither the connect nor a timer reads the document');
  assert.ok(apiRequests.length > 0 && apiRequests.every(endpoint => endpoint === '/v1/files/FIG22/meta'),
    `version checks only: ${JSON.stringify(apiRequests)}`);
  const waiting = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.match(waiting.figmaSession.trackedFiles[0].warning || '', /Use Scan Now/);
  apiRequests.length = 0;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'Scan Now reads the file for the other identity');
});

test('changing the scope purges stored scan state and reads at once', async () => {
  const project = await createConnectedFigmaProject('Figma Scope Purge');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = recordingFetch(apiRequests, async (endpoint) => {
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') return figmaApiResponse(200, EMPTY_PAGE_DOCUMENT);
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  apiRequests.length = 0;
  const changed = await callIpc('projects:set-figma-link', project.id, { action: 'preserve', scopeMode: 'entire-file' });
  assert.equal(changed.success, true);
  assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22'), true);
});

test('on a low seat a timer poll never reads the document, even before the first read', async () => {
  const project = await createConnectedFigmaProject('Figma Low Seat Timer');
  fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
  setFigmaTestRateLimitPolicy({ seat: 'low' });
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = recordingFetch(apiRequests, async (endpoint) => {
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') return figmaApiResponse(200, EMPTY_PAGE_DOCUMENT);
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
  try {
    await fireFigmaPollTimerAndSettle(apiRequests);
    // PR #385 (run 348): a timer never starts a first import, so on a project
    // that has never been read it sends no Figma request at all (stricter
    // than the low-seat rule's version check alone).
    assert.deepEqual(apiRequests, []);
    const workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.notEqual(workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');
    apiRequests.length = 0;
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'Scan Now still reads on a low seat');
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

// ---------- PR-2 correction round 1 (Fable B1, B2) ----------

function metaAndDocument(apiRequests, overrides = {}) {
  return recordingFetch(apiRequests, async (endpoint) => {
    if (overrides[endpoint]) return overrides[endpoint]();
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') return figmaApiResponse(200, EMPTY_PAGE_DOCUMENT);
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
}

test('stored scan state survives the launch-time account check, and a real sign-out purges it', async () => {
  const project = await createConnectedFigmaProject('Figma Account Purge');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);

  // Launch: restore publishes "checking" for the same account, then signs in.
  // The log is cleared BEFORE the account events, so the scan that resumes
  // watching is observed: it must not download the document again.
  apiRequests.length = 0;
  testAccountSession.publish('checking', '', { id: 'test-account' });
  restoreTestAccount();
  assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22/meta'), true, 'watching resumed and checked the version');
  await new Promise(resolve => originalSetTimeout(resolve, 100));
  assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'the same account keeps its stored state');

  // A real sign-out purges the stored scan state.  PR-7 fix round 3 (C8):
  // the file this Figma identity already read is not read again on its own;
  // the row says to use Scan Now, and Scan Now reads it.
  await assertSignInPurgeWaitsForScanNow(project, apiRequests,
    () => testAccountSession.publish('signed_out', 'Signed out of Crate.', null));
});

async function assertSignInPurgeWaitsForScanNow(project, apiRequests, leave) {
  apiRequests.length = 0;
  leave();
  restoreTestAccount();
  if (!(await waitForRequest(apiRequests, '/v1/files/FIG22/meta'))) {
    await callIpc('projects:start-watching', project.id);
    await waitForRequest(apiRequests, '/v1/files/FIG22/meta');
  }
  await new Promise(resolve => originalSetTimeout(resolve, 100));
  assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'no automatic re-read after the sign-in');
  const tracked = (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.trackedFiles[0];
  assert.match(tracked.warning || '', /^Use Scan Now in Settings to read this Figma file/, 'the purge left no stored result');
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'Scan Now reads it');
}

test('after a 429 on the document, a later poll does not start a new cooldown from the stored result', async () => {
  const project = await createConnectedFigmaProject('Figma No Replayed Rate Limit');
  const apiRequests = [];
  let limitDocument = false;
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests, {
    '/v1/files/FIG22': () => (limitDocument
      ? figmaApiResponse(429, {}, { 'retry-after': '1' })
      : figmaApiResponse(200, EMPTY_PAGE_DOCUMENT)),
  });
  // PR #385 (run 348): timers read only established projects (a first
  // import is user-started), so the stored-result rule is checked on a
  // later read: the first import is an empty, complete read.
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true);
  limitDocument = true;
  const limited = await callIpc('figma:scan-project', project.id);
  assert.equal(limited.rateLimited, true);
  await new Promise(resolve => originalSetTimeout(resolve, 1200));
  limitDocument = false;
  rendererMessages.length = 0;
  apiRequests.length = 0;
  await fireFigmaPollTimerAndSettle(apiRequests);
  const complete = rendererMessages.filter(message => message.channel === 'figma:scan-complete').pop();
  assert.ok(complete, 'the timer poll completed');
  assert.notEqual(complete.data.rateLimited, true, 'no cooldown without a new 429');
  apiRequests.length = 0;
  const now = await callIpc('figma:scan-project', project.id);
  assert.equal(now.success, true, 'Scan Now is not refused');
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true);
});

// ---------- PR-2 round-2 follow-ups (end to end) ----------

test('a token without the /meta scope is remembered and shown as a hint', async () => {
  const project = await createConnectedFigmaProject('Figma Scope Hint');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests, {
    '/v1/files/FIG22/meta': () => figmaApiResponse(403, {}),
    '/v1/files/FIG22?depth=1': () => figmaApiResponse(200, { name: 'Brand Cloud', version: '7', lastModified: '2026-12-01T10:00:00Z' }),
  });
  try {
    assert.equal((await callIpc('figma:status')).metaScopeMissing, false);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal((await callIpc('figma:status')).metaScopeMissing, true);
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

test('a failed image download keeps the file from being skipped as unchanged', async () => {
  const project = await createConnectedFigmaProject('Figma Failed Download Not Skipped');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  const imageDocument = { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [
    { id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'img-hero' }] }] }] } };
  let documentReady = false;
  fetchHandler = metaAndDocument(apiRequests, {
    '/v1/files/FIG22': () => figmaApiResponse(200, documentReady ? imageDocument : EMPTY_PAGE_DOCUMENT),
    '/v1/files/FIG22/images': () => figmaApiResponse(200, { meta: { images: { 'img-hero': 'https://cdn.figma.example/hero.png' } } }),
    '/hero.png': () => figmaApiResponse(500, {}),
  });
  // PR #385 (run 348): timers read only established projects, so the image
  // whose download fails arrives in a later read (Scan Now); the first
  // import is an empty, complete read.
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true);
  documentReady = true;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  rendererMessages.length = 0;
  apiRequests.length = 0;
  resetFigmaRequestBudgetBeforeTick();
  await fireFigmaPollTimerAndSettle(apiRequests);
  const complete = rendererMessages.filter(message => message.channel === 'figma:scan-complete').pop();
  assert.ok(complete, 'the timer poll completed');
  assert.equal(complete.data.candidateDiagnostics.readDecisionCounts.unchanged ?? 0, 0, 'an incomplete download is never skipped as unchanged');
});

// ---------- PR-2 follow-up wiring (Fable #369 L6) ----------

test('a low-seat timer never sends the Tier 1 depth=1 version request', async () => {
  const project = await createConnectedFigmaProject('Figma Low Seat No Depth');
  fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
  setFigmaTestRateLimitPolicy({ seat: 'low' });
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests, { '/v1/files/FIG22/meta': () => figmaApiResponse(403, {}) });
  try {
    await fireFigmaPollTimerAndSettle(apiRequests);
    assert.equal(apiRequests.includes('/v1/files/FIG22?depth=1'), false);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), false);
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
  void project;
});

test('an account error with no identity purges stored scan state', async () => {
  const project = await createConnectedFigmaProject('Figma Account Error Purge');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await assertSignInPurgeWaitsForScanNow(project, apiRequests,
    () => testAccountSession.publish('error', 'Saved sign-in could not be opened securely.', null));
});

test('a 401 on the document read stops polling even when /meta failed for another reason', async () => {
  const project = await createConnectedFigmaProject('Figma Document 401 Stops');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests, {
    '/v1/files/FIG22/meta': () => figmaApiResponse(500, {}),
    '/v1/files/FIG22': () => figmaApiResponse(401, {}),
  });
  rendererMessages.length = 0;
  await callIpc('figma:scan-project', project.id);
  assert.equal(rendererMessages.some(message => message.channel === 'figma:auth-error'), true);
  assert.equal(figmaSchedulerTimers().length, 0, 'polling stopped');
});

test('a low-seat initial scan does not run the depth=1 check once no /meta is known', async () => {
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: Date.now(), noMetaCheckedAt: null });
  setFigmaTestRateLimitPolicy({ seat: 'low' });
  fetchHandler = metaAndDocument(apiRequests, { '/v1/files/FIG22/meta': () => figmaApiResponse(403, {}) });
  try {
    const project = await createConnectedFigmaProject('Figma Low Seat Initial No Meta');
    await new Promise(resolve => originalSetTimeout(resolve, 200));
    assert.equal(apiRequests.includes('/v1/files/FIG22?depth=1'), false);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), false);
    void project;
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

// #384 fix c3 (P1, second arm): with no /meta known, a low-seat creation
// asks /meta; when Figma refuses it (403) the creation sends no Tier 1
// depth=1 fallback, as at base (base main.js:17644), and reads nothing.
test('#384 fix c3 (P1): a low-seat creation whose /meta is refused (403) sends no depth=1 fallback', async () => {
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
  setFigmaTestRateLimitPolicy({ seat: 'low' });
  fetchHandler = metaAndDocument(apiRequests, { '/v1/files/FIG22/meta': () => figmaApiResponse(403, {}) });
  try {
    const project = await createConnectedFigmaProject('Figma Low Seat Creation Meta Refused');
    await new Promise(resolve => originalSetTimeout(resolve, 200));
    assert.equal(apiRequests.includes('/v1/files/FIG22/meta'), true, `the creation asked /meta: ${JSON.stringify(apiRequests)}`);
    assert.equal(apiRequests.includes('/v1/files/FIG22?depth=1'), false, `no depth=1 fallback: ${JSON.stringify(apiRequests)}`);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'no document read');
    void project;
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

// ---------- PR-3b-2: Figma reads off the watcher slot ----------

async function waitForFigmaPollTimer() {
  for (let attempt = 0; attempt < 500; attempt++) {
    const pollers = figmaSchedulerTimers();
    if (pollers.length > 0) return pollers[0];
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.fail('the shared Figma scheduler has a poll armed');
}

const LANE_DOCUMENT = {
  version: '7',
  document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [
    { id: '2:1', type: 'RECTANGLE', name: 'Lane Photo', fills: [{ type: 'IMAGE', imageRef: 'img-lane' }] },
  ] }] },
};

function abortableFigmaFetch(apiRequests, aborted, { holdDocument = () => null } = {}) {
  return async (rawUrl, options = {}) => {
    const url = new URL(rawUrl);
    if (url.hostname === 'cdn.figma.test') {
      return { ok: true, status: 200, buffer: async () => Buffer.from('lane asset bytes'), json: async () => ({}) };
    }
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') {
      const hold = holdDocument();
      const signal = options.signal;
      return new Promise((resolve, reject) => {
        if (signal) {
          signal.addEventListener('abort', () => {
            aborted.push(endpoint);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        }
        if (hold) hold.then(() => resolve(figmaApiResponse(200, LANE_DOCUMENT)));
        else if (hold === null) resolve(figmaApiResponse(200, LANE_DOCUMENT));
      });
    }
    if (endpoint === '/v1/files/FIG22/images') {
      return figmaApiResponse(200, { meta: { images: { 'img-lane': 'https://cdn.figma.test/lane.png' } } });
    }
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  };
}

// Route B r2 (C1; #384 fix c1 MF-3): a timer never reads a document, so the
// racing read here is Scan Now's.  It reads off the watcher slot the same way
// (pollFigmaForProjectCore); the drain, join and read-once checks are kept.
test('a Scan Now read runs off the watcher slot: a package scan drains during it, joins it, and the file is read once', async () => {
  openFigmaTier1ForTests();
  const project = await createConnectedFigmaProject('Figma Lane Join');
  // PR #385 (run 348): a first import is user-started and staged, so this
  // later-import regression starts from a project whose Figma baseline is
  // already established (no stored read).
  const storedProject = fakeStoreInstance.data.projects.find(item => item.id === project.id);
  storedProject.figmaAssetBaselineEstablishedAt = Date.now() - 1000;
  const apiRequests = [];
  const aborted = [];
  let releaseDocument;
  const documentGate = new Promise(resolve => { releaseDocument = resolve; });
  useRealFigmaAutoTrackScan = true;
  fetchHandler = abortableFigmaFetch(apiRequests, aborted, { holdDocument: () => documentGate });

  const scanNow = callIpc('figma:scan-project', project.id);
  assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22'), true, 'the Scan Now read is streaming');
  const packageScan = callIpc('projects:pre-package-scan', project.id);
  // The package scan's own version check proves its watcher drain finished
  // while the Scan Now read was still running (it used to wait for the slot).
  await waitForCondition(
    () => apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22/meta').length >= 2,
    'the package scan passed its drain during the read',
    5000
  );
  assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22').length, 1);
  releaseDocument();
  const result = await packageScan;
  assert.equal(result.error, undefined);
  assert.equal((await scanNow).success, true);
  assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22').length, 1, 'the package scan joined the read');
  assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22/images').length, 1);
  assert.deepEqual(aborted, []);
  await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the asset is imported once');
  await new Promise(resolve => originalSetTimeout(resolve, 100));
  assert.equal(figmaAutoCount(await projectById(project.id)), 1, 'the Scan Now read commit does not duplicate it');
});

test('Scan Now during an open review writes nothing until the review is closed; an older or foreign close changes nothing', async () => {
  const project = await createLinkedFigmaProject('Figma Review Hold');
  setFigmaDownloadResponse('held asset');
  const readEntry = { ...LANE_SCOPE_ENTRY, readDecision: 'read' };
  nextFigmaScanResult = figmaScanResult([laneAsset('first')], [readEntry]);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await callIpc('projects:set-existing-assets-decision', project.id, 'include');
  assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
  const older = await callIpcRaw('projects:prepare-package-review', project.id);
  const review = await callIpcRaw('projects:prepare-package-review', project.id);
  assert.equal(typeof older.token, 'string');
  assert.equal(typeof review.token, 'string');
  assert.notEqual(older.token, review.token);

  nextFigmaScanResult = figmaScanResult([laneAsset('first'), laneAsset('second')], [readEntry]);
  const eventsBefore = rendererMessages.length;
  const started = Date.now();
  const held = await callIpc('figma:scan-project', project.id);
  assert.equal(held.success, true, 'Scan Now returns at once');
  assert.ok(Date.now() - started < 5000);
  assert.equal(figmaAutoCount(await projectById(project.id)), 1, 'no write during the review');
  assert.equal(rendererMessages.slice(eventsBefore).some(message => message.channel === 'figma:scan-complete'), false);

  assert.deepEqual(await callIpcRaw('projects:package-review-closed', project.id, older.token), { closed: false });
  assert.deepEqual(await callIpcRaw('projects:package-review-closed', 'another-project', review.token), { closed: false });
  await new Promise(resolve => originalSetTimeout(resolve, 50));
  assert.equal(figmaAutoCount(await projectById(project.id)), 1, 'a late or foreign close releases nothing');

  assert.deepEqual(await callIpcRaw('projects:package-review-closed', project.id, review.token), { closed: true });
  await waitForProject(project.id, item => figmaAutoCount(item) === 2, 'the held read lands when the review closes');
  assert.equal(rendererMessages.slice(eventsBefore).some(message => message.channel === 'figma:scan-complete'), true);
});

test('a review prepared during a Figma download is not held by it, and packaging with that review consumes its token', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-lane-review-'));
  try {
    const project = await createLinkedFigmaProject('Figma Review During Read');
    setFigmaDownloadResponse('first asset');
    const readEntry = { ...LANE_SCOPE_ENTRY, readDecision: 'read' };
    nextFigmaScanResult = figmaScanResult([laneAsset('first')], [readEntry]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);

    const download = setGatedFigmaDownloadResponse('second asset');
    nextFigmaScanResult = figmaScanResult([laneAsset('first'), laneAsset('second')], [readEntry]);
    const scanPromise = callIpc('figma:scan-project', project.id);
    await download.started;
    const started = Date.now();
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review.token, 'string', 'no package_scan_in_flight while the read downloads');
    assert.ok(Date.now() - started < 5000);

    // The read ends while the review is open: its in-progress flag is
    // released and Scan Now returns, but nothing is written.
    download.release();
    assert.equal((await scanPromise).success, true);
    assert.equal(figmaAutoCount(await projectById(project.id)), 1);

    // Packaging with the open review's token (as confirmPackage does) works
    // and packages exactly the reviewed file.  It ends the watch session, so
    // the held read is dropped rather than written afterwards.
    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpcRaw('projects:package', project.id, outputDir, review.token);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    await new Promise(resolve => originalSetTimeout(resolve, 50));
    assert.equal(figmaAutoCount(await projectById(project.id)), 1);
    assert.deepEqual(await callIpcRaw('projects:package-review-closed', project.id, review.token), { closed: false },
      'a consumed token cannot be closed');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

for (const action of ['pause', 'scope-change', 'disconnect', 'delete']) {
  test(`${action} during a streamed Figma read aborts the request at once and writes nothing`, async () => {
    const project = await createConnectedFigmaProject(`Figma Lane Abort ${action}`);
    await waitForFigmaPollTimer();
    const apiRequests = [];
    const aborted = [];
    useRealFigmaAutoTrackScan = true;
    // The document never arrives unless the request is aborted.
    fetchHandler = abortableFigmaFetch(apiRequests, aborted, { holdDocument: () => new Promise(() => {}) });
    const scan = callIpc('figma:scan-project', project.id);
    assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22'), true);
    const started = Date.now();
    if (action === 'pause') await callIpc('projects:pause', project.id);
    if (action === 'scope-change') {
      const changed = await callIpc('projects:set-figma-link', project.id, { action: 'preserve', scopeMode: 'entire-file' });
      assert.equal(changed.success, true);
    }
    if (action === 'disconnect') await callIpc('figma:disconnect');
    if (action === 'delete') await callIpc('projects:delete', project.id);
    await waitForCondition(() => aborted.includes('/v1/files/FIG22'), 'the document request is aborted', 3000);
    assert.ok(Date.now() - started < 3000);
    const settled = await Promise.race([scan.then(() => true), new Promise(resolve => originalSetTimeout(() => resolve(false), 3000))]);
    assert.equal(settled, true, 'Scan Now settles after the abort');
    if (action !== 'delete') assert.equal(figmaAutoCount(await projectById(project.id)), 0);
  });
}

// ---------- PR-3b-2 fix round 1 ----------

test('a background read held by a package scan never overwrites the package scan\'s newer page (Neon B1: node moved A to B)', async () => {
  storedFigmaToken = 'test-token';
  const project = await callIpc('projects:create', 'Figma Node Moved', 'branding', 'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?node-id=2-1');
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  await waitForCondition(() => !globalThis.__crateTestFigmaFirstImportRunning(project.id),
    'the creation\'s first import ended', 3000);
  const pageEntry = (pageId, pageName) => ({ ...LANE_SCOPE_ENTRY, lockedPageId: pageId, lockedPageName: pageName });
  const pageAsset = (name, pageId, pageName) => ({ ...laneAsset(name), name: `Asset ${pageName}`, figmaPageId: pageId, figmaPageName: pageName });
  let releaseA;
  let releaseB;
  const gateA = new Promise(resolve => { releaseA = resolve; });
  const gateB = new Promise(resolve => { releaseB = resolve; });
  let startedA = false;
  let startedB = false;
  fetchHandler = async (rawUrl) => {
    if (String(rawUrl).includes('page-a')) { startedA = true; await gateA; }
    if (String(rawUrl).includes('page-b')) { startedB = true; await gateB; }
    return { ok: true, status: 200, buffer: async () => Buffer.from(`bytes ${String(rawUrl).split('?')[0]}`), json: async () => ({}) };
  };
  // PR #385 (run 348): a background read racing a package scan is a LATER
  // import's (a first import is staged, and a Package click joins it), so
  // the first import is an empty, complete read of Page A.
  nextFigmaScanResult = figmaScanResult([], [pageEntry('1:1', 'Page A')]);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true);
  try {
    // A background read finds node 2:1 on Page A and is downloading its asset.
    nextFigmaScanResult = figmaScanResult([pageAsset('page-a', '1:1', 'Page A')], [pageEntry('1:1', 'Page A')]);
    const background = callIpc('figma:scan-project', project.id);
    await waitForCondition(() => startedA, 'the background download started', 3000);
    // The designer moves the node to Page B and clicks Package.
    nextFigmaScanResult = figmaScanResult([pageAsset('page-b', '1:2', 'Page B')], [pageEntry('1:2', 'Page B')]);
    const preScan = callIpc('projects:pre-package-scan', project.id);
    await waitForCondition(() => startedB, 'the package scan is downloading the Page B asset', 5000);
    releaseA();
    assert.equal((await background).success, true, 'the background read ends while the package scan runs');
    releaseB();
    // PR-4: the background read's head (its Page A lock) landed before the
    // package scan began, so this package scan fails closed on the moved
    // page and corrects the lock; its import is held and then dropped.
    const result = await preScan;
    assert.equal(typeof result.error, 'string', 'the first package scan fails closed on the moved page');
    await new Promise(resolve => originalSetTimeout(resolve, 150));
    nextFigmaScanResult = figmaScanResult([pageAsset('page-b', '1:2', 'Page B')], [pageEntry('1:2', 'Page B')]);
    assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined, 'the next package scan succeeds');

    const fresh = await projectById(project.id);
    const tracked = fresh.figmaSession.trackedFiles[0];
    assert.equal(tracked.lockedPageId, '1:2', 'the package scan\'s page stays locked');
    assert.equal(fresh.files.some(file => file.source === 'figma-auto' && file.figmaPageId === '1:1'), false,
      'the stale Page A asset is never imported');
    assert.equal(fresh.files.some(file => file.source === 'figma-auto' && file.figmaPageId === '1:2'), true);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    const names = (review.files || []).map(file => file.name);
    assert.equal(names.length, 1, JSON.stringify({ error: review.error || null, names }));
    assert.equal(names[0], 'Asset Page B.png');
  } finally {
    releaseA();
    releaseB();
  }
});

function lowSeatFigmaFetch(apiRequests, state) {
  return async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.hostname === 'cdn.figma.test') {
      return { ok: true, status: 200, buffer: async () => Buffer.from(`bytes ${url.pathname}`), json: async () => ({}) };
    }
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      if (state.metaGate) {
        const gate = state.metaGate;
        state.metaGate = null;
        await gate;
      }
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: state.version, last_touched_at: `2026-12-01T10:00:0${state.version}Z` } });
    }
    if (endpoint === '/v1/files/FIG22') {
      return figmaApiResponse(200, { version: state.version, document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One',
        children: state.images.map((ref, i) => ({ id: `2:${i + 1}`, type: 'RECTANGLE', name: `Photo ${ref}`, fills: [{ type: 'IMAGE', imageRef: ref }] })) }] } });
    }
    if (endpoint === '/v1/files/FIG22/images') {
      if (state.imagesGate) await state.imagesGate;
      return figmaApiResponse(200, { meta: { images: Object.fromEntries(state.images.map(ref => [ref, `https://cdn.figma.test/${ref}.png`])) } });
    }
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  };
}

test('a low-seat timer deferral never replaces a held Scan Now read: its asset lands when the review closes (Fable M1)', async () => {
  const project = await createConnectedFigmaProject('Figma Low Seat Hold');
  await waitForFigmaPollTimer();
  const apiRequests = [];
  const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
  useRealFigmaAutoTrackScan = true;
  fetchHandler = lowSeatFigmaFetch(apiRequests, state);
  try {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first asset is imported');
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
    setFigmaTestRateLimitPolicy({ seat: 'low' });
    state.version = '8';
    state.images = ['img-a', 'img-b'];
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review.token, 'string');
    apiRequests.length = 0;
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22').length, 1, 'Scan Now read the document');
    assert.equal(figmaAutoCount(await projectById(project.id)), 1, 'held during the review');
    // The 60 s timer fires while the review is open: a low-seat deferral.
    await fireFigmaPollTimerAndSettle(apiRequests);
    assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22').length, 1, 'the timer did not read');
    assert.deepEqual(await callIpcRaw('projects:package-review-closed', project.id, review.token), { closed: true });
    await waitForProject(project.id, item => figmaAutoCount(item) === 2, 'the held read lands');
    const workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.equal(workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready');
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

test('a timer result decided before a package scan\'s own pass is decided again from what that pass read (Fable L1; fix round 1)', async () => {
  const project = await createConnectedFigmaProject('Figma Stale Order');
  const poller = await waitForFigmaPollTimer();
  const apiRequests = [];
  const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
  useRealFigmaAutoTrackScan = true;
  fetchHandler = lowSeatFigmaFetch(apiRequests, state);
  let releaseMeta = () => {};
  let releaseImages = () => {};
  try {
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(figmaAutoCount(await projectById(project.id)), 1);
    fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
    setFigmaTestRateLimitPolicy({ seat: 'low' });
    state.version = '8';
    state.images = ['img-a', 'img-b'];
    apiRequests.length = 0;
    // The timer's version check is in flight when the user clicks Package.
    state.metaGate = new Promise(resolve => { releaseMeta = resolve; });
    state.imagesGate = new Promise(resolve => { releaseImages = resolve; });
    poller.fn(...poller.args);
    await waitForRequest(apiRequests, '/v1/files/FIG22/meta');
    const packageScan = callIpc('projects:pre-package-scan', project.id);
    await waitForRequest(apiRequests, '/v1/files/FIG22');
    releaseMeta();
    await new Promise(resolve => originalSetTimeout(resolve, 100));
    releaseImages();
    const result = await packageScan;
    assert.equal(result.error, undefined);
    await new Promise(resolve => originalSetTimeout(resolve, 300));
    const after = await projectById(project.id);
    assert.equal(figmaAutoCount(after), 2, 'the package scan imported the new asset');
    const tracked = after.figmaSession.trackedFiles[0];
    // The timer saw version 8 before the package scan had read it. By the time
    // its result lands, the project holds version 8, so it asks for no Scan Now.
    assert.equal(tracked.readDeferredReason ?? null, null, 'the file was read since');
    assert.equal(tracked.warning ?? null, null);
    assert.equal((await callIpc('projects:get-asset-workspace', project.id)).trackedFigmaFiles[0].figmaScanStatus, 'ready');
    assert.equal(tracked.lockStatus, 'locked');
    assert.equal(tracked.lockedPageId, '1:1', 'the lock the package scan wrote stays');
  } finally {
    releaseMeta();
    releaseImages();
    fakeStoreInstance.delete('figmaRequestState');
  }
});

// ---------- PR-3b-3: pre-package reuse (D3) and page labels (PR-3.11) ----------

test('a package scan reuses a completed read of the same version: no document read, only the image map (D3)', async () => {
  const project = await createConnectedFigmaProject('Figma Reuse');
  await waitForFigmaPollTimer();
  const apiRequests = [];
  const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
  useRealFigmaAutoTrackScan = true;
  fetchHandler = lowSeatFigmaFetch(apiRequests, state);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');

  apiRequests.length = 0;
  const reused = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(reused.error, undefined);
  // PR-4 / Phase 2C: every asset is present in the manifest (even while
  // deferred before Include), so the version check alone suffices.
  assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta'],
    'only the live version check: no document, no image map, no download');

  // Hydrate the included row first, then remove its cache file to exercise
  // 3b-3's vanished-file reuse (image map again, still no document read).
  await callIpc('projects:set-existing-assets-decision', project.id, 'include');
  assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
  const imported = (await projectById(project.id)).files.find(file => file.source === 'figma-auto');
  fs.rmSync(imported.path, { force: true });
  apiRequests.length = 0;
  const partial = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(partial.error, undefined);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'the document is not read again');
  assert.equal(apiRequests.includes('/v1/files/FIG22/meta'), true, 'the live version check ran');

  // After an edit the version differs: the package scan reads the file.
  state.version = '8';
  state.images = ['img-a', 'img-b'];
  apiRequests.length = 0;
  const reread = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(reread.error, undefined);
  assert.equal(apiRequests.includes('/v1/files/FIG22'), true, 'a package right after an edit never reuses the earlier read');
  assert.equal(figmaAutoCount(await projectById(project.id)), 2);

  // A failed live version check fails closed: no reuse, no package.
  fetchHandler = recordingFetch(apiRequests, async (endpoint) => {
    if (endpoint === '/v1/files/FIG22/meta') return figmaApiResponse(500, {});
    if (endpoint === '/v1/files/FIG22?depth=1') return figmaApiResponse(500, {});
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  });
  const failed = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(typeof failed.error, 'string');
});

test('after Entire File → Current Page, and page A → page B, only the new page\'s assets are packaged (PR-3.11)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-relabel-'));
  try {
    storedFigmaToken = 'test-token';
    const project = await callIpc('projects:create', 'Figma Relabel', 'branding', 'entire-file',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1');
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    setFigmaDownloadResponse('relabel bytes');
    const asset = (name, pageId, pageName) => ({ ...laneAsset(name), name: `Asset ${name}`, figmaPageId: pageId, figmaPageName: pageName });
    // An Entire File scan imports A (on page 1:1) and B (on page 1:2) with no page.
    nextFigmaScanResult = figmaScanResult([asset('page-a', null, null), asset('page-b', null, null)], [{
      ...LANE_SCOPE_ENTRY, scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null, lockedPageName: null,
    }]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal(figmaAutoCount(await projectById(project.id)), 2);

    // Switch to Current Page (page 1:1).  The scan finds A again, on page 1:1.
    nextFigmaScanResult = figmaScanResult([asset('page-a', '1:1', 'Page One')], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('projects:set-figma-link', project.id, { action: 'preserve', scopeMode: 'current-page' })).success, true);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    let fresh = await projectById(project.id);
    const rowA = fresh.files.find(file => /page-a/.test(file.figmaAssetIdentity || '') || /page[-_]a/i.test(file.name));
    const rowB = fresh.files.find(file => /page-b/.test(file.figmaAssetIdentity || '') || /page[-_]b/i.test(file.name));
    assert.equal(rowA.figmaPageId, '1:1', 'A moves onto the locked page');
    assert.equal(rowA.figmaScopeMode, 'current-page');
    assert.equal(rowB.figmaPageId, null, 'B, not in this page\'s result, keeps its label');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    let result = await callIpc('projects:package', project.id, path.join(tmpRoot, 'out-a'));
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1, 'only page A\'s asset is packaged');
    assert.equal(fs.readdirSync(path.join(packageFolder(path.join(tmpRoot, 'out-a'), 'Figma Relabel'), 'PNG')).some(name => /page[-_]a/i.test(name)), true);

    // Page A → page B: the scan of page 1:2 finds B; A keeps page 1:1.
    await callIpc('projects:start-watching', project.id);
    nextFigmaScanResult = figmaScanResult([asset('page-b', '1:2', 'Page Two')], [{ ...LANE_SCOPE_ENTRY, lockedPageId: '1:2', lockedPageName: 'Page Two' }]);
    assert.equal((await callIpc('projects:set-figma-link', project.id, {
      action: 'replace', url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A2', scopeMode: 'current-page',
    })).success, true);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    // (Merged with PR-5: the link change's own rescan may still be running
    // when Scan Now arrives, which then returns at once; the relabel lands
    // with that rescan.)
    fresh = await waitForProject(project.id, item => {
      const row = item.files.find(file => /page[-_]b/i.test(file.name));
      return !!row && row.figmaPageId === '1:2';
    }, 'B moves onto page 1:2');
    assert.equal(fresh.files.find(file => file === fresh.files.find(row => /page[-_]b/i.test(row.name))).figmaPageId, '1:2');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    result = await callIpc('projects:package', project.id, path.join(tmpRoot, 'out-b'));
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1, 'only page B\'s asset is packaged');
    assert.equal(fs.readdirSync(path.join(packageFolder(path.join(tmpRoot, 'out-b'), 'Figma Relabel'), 'PNG')).some(name => /page[-_]b/i.test(name)), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a package scan relabels the rows it finds on its page, inside its own scan (PR-3.11)', async () => {
  storedFigmaToken = 'test-token';
  const project = await callIpc('projects:create', 'Figma Relabel Prescan', 'branding', 'entire-file',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1');
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  setFigmaDownloadResponse('relabel bytes');
  const asset = (name, pageId, pageName) => ({ ...laneAsset(name), name: `Asset ${name}`, figmaPageId: pageId, figmaPageName: pageName });
  nextFigmaScanResult = figmaScanResult([asset('page-a', null, null), asset('page-b', null, null)], [{
    ...LANE_SCOPE_ENTRY, scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null, lockedPageName: null,
  }]);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await callIpc('projects:set-existing-assets-decision', project.id, 'include');
  // The link change's own rescan finds nothing, so only the package scan can relabel.
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const scansBefore = figmaScanInvocationCount;
  assert.equal((await callIpc('projects:set-figma-link', project.id, { action: 'preserve', scopeMode: 'current-page' })).success, true);
  await waitForCondition(() => figmaScanInvocationCount > scansBefore, 'the link change rescans', 3000);
  await new Promise(resolve => originalSetTimeout(resolve, 100));
  assert.equal((await projectById(project.id)).files.find(file => /page[-_]a/i.test(file.name)).figmaPageId, null);
  nextFigmaScanResult = figmaScanResult([asset('page-a', '1:1', 'Page One')], [LANE_SCOPE_ENTRY]);
  const preScan = await callIpc('projects:pre-package-scan', project.id);
  assert.equal(preScan.error, undefined);
  const fresh = await projectById(project.id);
  const rowA = fresh.files.find(file => /page[-_]a/i.test(file.name));
  const rowB = fresh.files.find(file => /page[-_]b/i.test(file.name));
  assert.equal(rowA.figmaPageId, '1:1');
  assert.equal(rowA.figmaScopeMode, 'current-page');
  assert.equal(rowB.figmaPageId, null);
});

// ---------- PR-4: import thousands of Figma assets ----------

function bulkAsset(index) {
  return {
    url: `https://cdn.figma.example/bulk-${index}.png?token=SHOULD_NOT_APPEAR_TOKEN`,
    nodeId: `bulk-ref-${index}`,
    imageRef: `bulk-ref-${index}`,
    name: `Bulk ${index}`,
    format: 'png',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
  };
}

test('10,000 assets import in batches, resume after a forced interruption with zero re-downloads; each write\'s row work stays in its budget (the per-write floor is measured, not bounded)', { timeout: 480000 }, async () => {
  const COUNT = Number(process.env.CRATE_FIGMA_BULK_COUNT || 10000);
  recordFakeStoreHistory = false;
  const fetchCounts = new Map();
  let fetches = 0;
  let stopAfter = Infinity;
  let interrupted = null;
  const hydrateBounded = async (projectId, limitMs) => {
    const deadline = Date.now() + limitMs;
    let scan = await callIpc('projects:pre-package-scan', projectId);
    while (scan && scan.figmaImport && ['started', 'running'].includes(scan.figmaImport.outcome)) {
      assert.ok(Date.now() < deadline, `10k Package hydration exceeded ${Math.round(limitMs / 1000)}s bound`);
      scan = await callIpc('projects:pre-package-scan', projectId);
    }
    return scan;
  };
  try {
    const project = await createLinkedFigmaProject('Figma Bulk Import');
    // PR #385 (run 348): this test measures LATER imports, which keep their
    // chunked writes and this gate.  A first import is staged and released
    // whole (its gate is SP-02a/SP-02c in figma-staged-first-import), so the
    // project's first import here is an empty, complete read.
    nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true,
      'the empty first import established the baseline');
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    fetchHandler = async (rawUrl) => {
      const key = String(rawUrl).split('?')[0];
      fetchCounts.set(key, (fetchCounts.get(key) || 0) + 1);
      fetches += 1;
      if (fetches === stopAfter && interrupted) {
        const trigger = interrupted;
        interrupted = null;
        trigger();
      }
      // A real response arrives in a later turn; an at-once one would let a
      // lane run a whole batch in one turn and blur the stall measurement.
      await new Promise(resolve => originalSetTimeout(resolve, 0));
      return { ok: true, status: 200, buffer: async () => Buffer.from(`bulk ${key}`), json: async () => ({}) };
    };
    nextFigmaScanResult = figmaScanResult(Array.from({ length: COUNT }, (_, i) => bulkAsset(i)), [LANE_SCOPE_ENTRY]);

    // Leg 1 (Phase 2C bulk deferred inventory): post-baseline >50 bulk arrival
    // defers uncached bytes (0 CDN fetches), writes in bounded chunks, pauses
    // mid-import on the Nth poll write, and resumes cleanly to all 10,000 rows.
    const stopAfterWrites = Math.max(1, Math.min(10, Math.ceil(COUNT / 600)));
    let pollWrites = 0;
    let resolveInventoryInterrupted = null;
    const inventoryInterruptedAt = new Promise(resolve => { resolveInventoryInterrupted = resolve; });
    const origLog = console.log;
    console.log = (...args) => {
      const line = String(args[0]);
      if (/import write \(poll\): added=\d+ items=\d+ ms=\d+ rowsMs=\d+/.test(line)) {
        pollWrites += 1;
        if (pollWrites === stopAfterWrites && resolveInventoryInterrupted) {
          const trigger = resolveInventoryInterrupted;
          resolveInventoryInterrupted = null;
          trigger();
        }
      }
      origLog(...args);
    };
    let firstRun = null;
    try {
      firstRun = callIpc('figma:scan-project', project.id);
      const firstRunEnded = firstRun.then(() => 'ended', () => 'ended');
      assert.equal(
        await Promise.race([inventoryInterruptedAt.then(() => 'interrupted'), firstRunEnded]),
        'interrupted',
        `bulk deferred inventory reached ${stopAfterWrites} chunked writes before completing`
      );
      await callIpc('projects:pause', project.id);
      await firstRun;
    } finally {
      console.log = origLog;
    }
    assert.equal(fetches, 0, 'Phase 2C bulk post-baseline inventory defers bytes with zero CDN fetches');
    const afterStop = figmaAutoCount(await projectById(project.id));
    assert.ok(afterStop > 0 && afterStop < COUNT, `part of the deferred inventory landed before the stop (${afterStop})`);

    // Resume inventory: watching again completes the remaining deferred rows in
    // bounded chunks with zero CDN fetches and row work within the 100 ms budget.
    const chunkTimes = [];
    let maxGap = 0;
    let sampling = true;
    let lastTick = Date.now();
    // Event-loop gaps over 100 ms, each with the last log line before it,
    // so the PR body can say which step blocked.
    let lastLine = 'start';
    const longGaps = [];
    const sample = () => {
      if (!sampling) return;
      const now = Date.now();
      maxGap = Math.max(maxGap, now - lastTick);
      if (now - lastTick > 100) longGaps.push(`${now - lastTick}ms after "${lastLine}"`);
      lastTick = now;
      originalSetTimeout(sample, 5);
    };
    sample();
    let tailLogged = false;
    const { output } = await captureConsole(async () => {
      const captured = console.log;
      console.log = (...args) => {
        lastLine = String(args[0]).slice(0, 90);
        if (/Added \d+ Figma assets/.test(lastLine)) tailLogged = true;
        captured(...args);
      };
      await callIpc('projects:start-watching', project.id);
      // Wait for the import's tail without reading the projects meanwhile:
      // a projects read normalizes every row and would add its own gaps.
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline && !tailLogged) {
        await new Promise(resolve => originalSetTimeout(resolve, 50));
      }
      // The tail's one file-state send runs in a later turn.
      await new Promise(resolve => originalSetTimeout(resolve, 500));
    });
    sampling = false;
    assert.equal(tailLogged, true, 'resumed 10k deferred inventory logged its completion tail within 180s');
    for (const match of output.matchAll(/import write \(poll\): added=\d+ items=(\d+) ms=(\d+) rowsMs=(\d+)/g)) {
      chunkTimes.push({ items: Number(match[1]), ms: Number(match[2]), rowsMs: Number(match[3]) });
    }

    assert.equal(figmaAutoCount(await projectById(project.id)), COUNT);
    assert.equal(fetches, 0, 'resumed 10k deferred inventory still performed zero CDN fetches');
    // The rest came in many writes, not one.
    assert.ok(chunkTimes.length >= Math.min(10, Math.ceil((COUNT - afterStop) / 200)), `${chunkTimes.length} writes`);
    assert.ok(Math.max(...chunkTimes.map(chunk => chunk.items)) < COUNT - afterStop);
    // The calibrated bound.  A write's main-thread block is the row work on
    // its 50 ms budget plus the project's per-write cost (the floor: every
    // write normalizes the whole project, one realpath per row, so it grows
    // with the rows).  The budgeted part stays within about 100 ms; the
    // floor is measured here and reported (PR body).
    const maxRows = Math.max(...chunkTimes.map(chunk => chunk.rowsMs));
    const floors = chunkTimes.map(chunk => chunk.ms - chunk.rowsMs).sort((a, b) => a - b);
    const maxChunk = Math.max(...chunkTimes.map(chunk => chunk.ms));
    console.log(`BULK_IMPORT_MEASURE count=${COUNT} chunks=${chunkTimes.length} maxChunkMs=${maxChunk} ` +
      `maxRowsMs=${maxRows} floorMs(min/median/max)=${floors[0]}/${floors[Math.floor(floors.length / 2)]}/${floors[floors.length - 1]} ` +
      `maxEventLoopGapMs=${maxGap}`);
    console.log(`BULK_IMPORT_GAPS ${longGaps.join(' | ')}`);
    assert.ok(maxRows <= 100, `the budgeted row work of one write took ${maxRows} ms`);

    // Leg 2 (real network download phase — Package hydration of all 10,000 rows):
    // interrupt at COUNT/3 downloads, resume hydration, and prove partial-byte
    // cache persistence with zero re-downloads of already-stored files.
    const indexOf = name => { const match = /bulk[_-](\d+)/i.exec(name); return match ? Number(match[1]) : null; };
    stopAfter = Math.floor(COUNT / 3);
    const hydrationInterruptedAt = new Promise(resolve => { interrupted = resolve; });
    const firstHydration = hydrateBounded(project.id, 180000);
    const firstHydrationEnded = firstHydration.then(() => 'ended', () => 'ended');
    assert.equal(
      await Promise.race([hydrationInterruptedAt.then(() => 'interrupted'), firstHydrationEnded]),
      'interrupted',
      `10k Package hydration reached fetch ${stopAfter} before ending`
    );
    await callIpc('projects:pause', project.id);
    await firstHydration;
    await new Promise(resolve => originalSetTimeout(resolve, 50));
    const cacheDir = projectCacheDir('figma-assets', project.id);
    const storedAtStop = new Set(
      (fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []).map(indexOf).filter(n => n !== null)
    );
    assert.ok(storedAtStop.size > 0 && storedAtStop.size < COUNT, `part of hydration bytes landed on disk before pause (${storedAtStop.size})`);
    const countsAtStop = new Map(fetchCounts);

    // Resume Package hydration: already-stored cache files are reused with zero
    // re-downloads and all 10,000 rows finish hydrated.
    stopAfter = Infinity;
    interrupted = null;
    await callIpc('projects:start-watching', project.id);
    const resumedHydration = await hydrateBounded(project.id, 240000);
    assert.equal(resumedHydration && resumedHydration.error, undefined, `resumed 10k hydration succeeded: ${JSON.stringify(resumedHydration && resumedHydration.error)}`);
    const finalProject = await projectById(project.id);
    const finalFigmaRows = (finalProject.files || []).filter(file => file.source === 'figma-auto');
    assert.equal(finalFigmaRows.length, COUNT, 'all 10,000 Figma rows remain present after hydration');
    assert.equal(finalFigmaRows.filter(file => file.figmaBytesDeferred === true || !file.path).length, 0, 'all 10,000 rows are hydrated with disk paths');

    // Zero re-downloads: nothing stored before the stop is fetched again.
    // The only repeats are requests that were in flight at the stop and
    // were aborted (at most one per download lane), whose bytes never came.
    const refetched = [...fetchCounts.entries()].filter(([, count]) => count > 1).map(([url]) => indexOf(url));
    assert.equal(refetched.filter(index => storedAtStop.has(index)).length, 0, 'no stored asset is fetched again');
    assert.ok(refetched.length <= 4, `${refetched.length} aborted in-flight requests were repeated`);
    assert.ok(refetched.every(index => countsAtStop.get(`https://cdn.figma.example/bulk-${index}.png`) === 1));
    assert.ok(fetches <= COUNT + 4, `${fetches} requests for ${COUNT} assets`);
  } finally {
    recordFakeStoreHistory = true;
  }
});

test('a CDN 403 or 410 refreshes the URLs once per batch (image map for refs, /images for rendered nodes) and retries', async () => {
  for (const status of [403, 410]) {
    // The new project's first scan finds nothing; the scan below is the one.
    nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
    const project = await createLinkedFigmaProject(`Figma CDN ${status}`);
    establishEmptyFigmaBaseline(project.id);
    const requests = [];
    const refAsset = name => ({ ...laneAsset(`${name}-${status}`), url: `https://cdn.figma.example/old-${name}-${status}.png?sig=OLD` });
    const nodeAsset = { ...laneAsset(`node-${status}`), nodeId: `9:${status}`, url: `https://cdn.figma.example/old-node-${status}.png?sig=OLD` };
    delete nodeAsset.imageRef;
    nextFigmaScanResult = figmaScanResult([refAsset('a'), refAsset('b'), nodeAsset], [LANE_SCOPE_ENTRY]);
    fetchHandler = recordingFetch(requests, async (endpoint) => {
      if (endpoint.startsWith('/old-')) return figmaApiResponse(status, {});
      if (endpoint === '/v1/files/FIG22/images') {
        return figmaApiResponse(200, { meta: { images: {
          [`img-a-${status}`]: `https://cdn.figma.example/new-a-${status}.png?sig=NEW`,
          [`img-b-${status}`]: `https://cdn.figma.example/new-b-${status}.png?sig=NEW`,
        } } });
      }
      if (endpoint === `/v1/images/FIG22?ids=9:${status}&format=png&scale=2`) {
        return figmaApiResponse(200, { images: { [`9:${status}`]: `https://cdn.figma.example/new-node-${status}.png?sig=NEW` } });
      }
      if (endpoint.startsWith('/new-')) return { ok: true, status: 200, buffer: async () => Buffer.from(`fresh ${endpoint}`), json: async () => ({}) };
      throw new Error(`Unexpected request: ${endpoint}`);
    });
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(figmaAutoCount(await projectById(project.id)), 3, `${status}: all three are imported after the refresh`);
    assert.equal(requests.filter(endpoint => endpoint === '/v1/files/FIG22/images').length, 1, `${status}: one image map for both refs`);
    assert.equal(requests.filter(endpoint => endpoint.startsWith('/v1/images/FIG22')).length, 1, `${status}: one render request`);
    for (const name of ['a', 'b', 'node']) {
      assert.equal(requests.filter(endpoint => endpoint.startsWith(`/old-${name}-`)).length, 1, `${status}: ${name} old URL once`);
      assert.equal(requests.filter(endpoint => endpoint.startsWith(`/new-${name}-`)).length, 1, `${status}: ${name} retried once`);
    }
    // Refreshed URLs stay in memory: none reaches the store.
    assert.doesNotMatch(JSON.stringify(fakeStoreInstance.data), /sig=NEW|cdn\.figma\.example/);
  }
});

test('a URL that fails again after its refresh is not retried twice, and the import is incomplete', async () => {
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const project = await createLinkedFigmaProject('Figma CDN Twice');
  establishEmptyFigmaBaseline(project.id);
  const requests = [];
  nextFigmaScanResult = figmaScanResult([
    { ...laneAsset('gone'), url: 'https://cdn.figma.example/old-gone.png?sig=OLD' },
    { ...laneAsset('fine'), url: 'https://cdn.figma.example/fine.png?sig=OK' },
  ], [LANE_SCOPE_ENTRY]);
  fetchHandler = recordingFetch(requests, async (endpoint) => {
    if (endpoint.startsWith('/old-gone') || endpoint.startsWith('/new-gone')) return figmaApiResponse(403, {});
    if (endpoint === '/v1/files/FIG22/images') {
      return figmaApiResponse(200, { meta: { images: { 'img-gone': 'https://cdn.figma.example/new-gone.png?sig=NEW' } } });
    }
    if (endpoint.startsWith('/fine')) return { ok: true, status: 200, buffer: async () => Buffer.from('fine'), json: async () => ({}) };
    throw new Error(`Unexpected request: ${endpoint}`);
  });
  rendererMessages.length = 0;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const files = (await projectById(project.id)).files.filter(file => file.source === 'figma-auto');
  assert.deepEqual(files.map(file => /fine/i.test(file.name)), [true], 'only the good asset is imported');
  assert.equal(requests.filter(endpoint => endpoint === '/v1/files/FIG22/images').length, 1, 'one refresh');
  assert.equal(requests.filter(endpoint => endpoint.startsWith('/new-gone')).length, 1, 'one retry, no second refresh');
  // A failed refresh (the image map fails) leaves the asset failed too.
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const second = await createLinkedFigmaProject('Figma CDN Map Fails');
  establishEmptyFigmaBaseline(second.id);
  requests.length = 0;
  nextFigmaScanResult = figmaScanResult([{ ...laneAsset('lost'), url: 'https://cdn.figma.example/old-lost.png?sig=OLD' }], [LANE_SCOPE_ENTRY]);
  fetchHandler = recordingFetch(requests, async (endpoint) => (
    endpoint === '/v1/files/FIG22/images' ? figmaApiResponse(500, {}) : figmaApiResponse(410, {})
  ));
  assert.equal((await callIpc('figma:scan-project', second.id)).success, true);
  assert.equal(figmaAutoCount(await projectById(second.id)), 0);
  assert.deepEqual(requests.filter(endpoint => !endpoint.startsWith('/v1/files/FIG22/images')), ['/old-lost.png?sig=OLD']);
});

test('a cached image is reused only when verified and non-empty; a rendered node is always fetched again', async () => {
  const counts = new Map();
  const handler = async (rawUrl) => {
    const key = String(rawUrl).split('?')[0];
    counts.set(key, (counts.get(key) || 0) + 1);
    return { ok: true, status: 200, buffer: async () => Buffer.from(`bytes ${key}`), json: async () => ({}) };
  };
  // Learn the asset's deterministic cache name from a first project.
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const first = await createLinkedFigmaProject('Figma Cache Name');
  establishEmptyFigmaBaseline(first.id);
  fetchHandler = handler;
  const renderNode = { ...laneAsset('render-node'), nodeId: '9:77' };
  delete renderNode.imageRef;
  nextFigmaScanResult = figmaScanResult([laneAsset('cached-empty'), renderNode], [LANE_SCOPE_ENTRY]);
  assert.equal((await callIpc('figma:scan-project', first.id)).success, true);
  const names = fs.readdirSync(projectCacheDir('figma-assets', first.id));
  const [cacheName] = names.filter(name => /cached[-_]empty/i.test(name));
  const [nodeName] = names.filter(name => /render[-_]node/i.test(name));
  assert.ok(cacheName && nodeName);

  // A second project: its cache folder made by a real import, then an empty
  // file at that asset's cache path (a write that never finished).
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const second = await createLinkedFigmaProject('Figma Cache Empty');
  establishEmptyFigmaBaseline(second.id);
  nextFigmaScanResult = figmaScanResult([laneAsset('cache-folder')], [LANE_SCOPE_ENTRY]);
  assert.equal((await callIpc('figma:scan-project', second.id)).success, true);
  const emptyPath = path.join(projectCacheDir('figma-assets', second.id), cacheName);
  fs.writeFileSync(emptyPath, '', { mode: 0o600 });
  counts.clear();
  nextFigmaScanResult = figmaScanResult([laneAsset('cache-folder'), laneAsset('cached-empty')], [LANE_SCOPE_ENTRY]);
  assert.equal((await callIpc('figma:scan-project', second.id)).success, true);
  assert.equal(counts.get('https://cdn.figma.example/cached-empty.png'), 1, 'the empty file is not reused');
  assert.ok(fs.statSync(emptyPath).size > 0, 'and is replaced by the downloaded bytes');
  assert.equal(figmaAutoCount(await projectById(second.id)), 2);
  // A verified, non-empty file is reused without a request.
  nextFigmaScanResult = figmaScanResult([], [LANE_SCOPE_ENTRY]);
  const third = await createLinkedFigmaProject('Figma Cache Full');
  establishEmptyFigmaBaseline(third.id);
  nextFigmaScanResult = figmaScanResult([laneAsset('cache-folder')], [LANE_SCOPE_ENTRY]);
  assert.equal((await callIpc('figma:scan-project', third.id)).success, true);
  fs.writeFileSync(path.join(projectCacheDir('figma-assets', third.id), cacheName), 'earlier bytes', { mode: 0o600 });
  // A rendered node's render can change under the same id: never reused.
  fs.writeFileSync(path.join(projectCacheDir('figma-assets', third.id), nodeName), 'earlier render', { mode: 0o600 });
  counts.clear();
  nextFigmaScanResult = figmaScanResult([laneAsset('cached-empty'), renderNode], [LANE_SCOPE_ENTRY]);
  assert.equal((await callIpc('figma:scan-project', third.id)).success, true);
  assert.equal(counts.get('https://cdn.figma.example/cached-empty.png'), undefined, 'the image is reused, no request');
  assert.equal(counts.get('https://cdn.figma.example/render-node.png'), 1, 'the render is fetched again');
  assert.equal(fs.readFileSync(path.join(projectCacheDir('figma-assets', third.id), nodeName), 'utf8'),
    'bytes https://cdn.figma.example/render-node.png');
  assert.equal(figmaAutoCount(await projectById(third.id)), 3);
});

// ---------- PR-4 fix round 1: the reviewers' probes ----------

// Neon B1 / Fable F1: after a package scan, a poll that reads nothing (or
// is refused) still lands.  Read order guards a stale result's document
// state only.
for (const withPackageScan of [false, true]) {
  const label = withPackageScan ? 'after a package scan' : 'control';

  test(`fix round 1 (Fable A, ${label}): an unchanged poll sends scan-complete, and a changed file shows as waiting`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    const project = await createConnectedFigmaProject(`Fix1 A ${label}`);
    await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);

    const before = rendererMessages.length;
    resetFigmaRequestBudgetBeforeTick();
    await fireFigmaPollTimerAndSettle(apiRequests);
    await new Promise(resolve => originalSetTimeout(resolve, 150));
    const unchangedLanded = rendererMessages.slice(before).some(message => message.channel === 'figma:scan-complete');

    state.version = '8';
    resetFigmaRequestBudgetBeforeTick();
    await fireFigmaPollTimerAndSettle(apiRequests);
    await new Promise(resolve => originalSetTimeout(resolve, 150));
    const fresh = await projectById(project.id);
    const workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.deepEqual({
      unchangedLanded,
      deferred: fresh.figmaSession.trackedFiles[0].readDeferredReason || null,
      status: workspace.trackedFigmaFiles[0].figmaScanStatus,
    }, { unchangedLanded: true, deferred: 'low-seat', status: 'waiting' }, 'route B r2 (C1 rule 3; #384 fix c1 MF-3): a timer defers to Scan Now, never paces');
  });

  test(`fix round 1 (Fable B, ${label}): a low-seat timer poll tells the user to use Scan Now for a changed file`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    try {
      const project = await createConnectedFigmaProject(`Fix1 B ${label}`);
      await waitForFigmaPollTimer();
      assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
      await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
      if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
      fakeStoreInstance.set('figmaRequestState', { rateLimitType: 'low', noMetaAt: null, noMetaCheckedAt: null });
      state.version = '8';
      state.images = ['img-a', 'img-b'];
      resetFigmaRequestBudgetBeforeTick();
      await fireFigmaPollTimerAndSettle(apiRequests);
      await new Promise(resolve => originalSetTimeout(resolve, 150));
      const tracked = (await projectById(project.id)).figmaSession.trackedFiles[0];
      assert.equal(tracked.readDeferredReason, 'low-seat');
      assert.match(String(tracked.warning || ''), /Scan Now/);
    } finally {
      fakeStoreInstance.delete('figmaRequestState');
    }
  });

  test(`fix round 1 (Fable C, ${label}): a token rejected on a timer poll is reported to the renderer`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    const project = await createConnectedFigmaProject(`Fix1 C ${label}`);
    const poller = await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
    fetchHandler = recordingFetch(apiRequests, async () => figmaApiResponse(401, {}));
    rendererMessages.length = 0;
    resetFigmaRequestBudgetBeforeTick();
    poller.fn(...poller.args);
    await new Promise(resolve => originalSetTimeout(resolve, 400));
    assert.deepEqual({
      authErrorSent: rendererMessages.some(message => message.channel === 'figma:auth-error'),
      pollingStopped: [...activeIntervalCallbacks.values()].filter(entry => entry.delay === 60000).length === 0,
    }, { authErrorSent: true, pollingStopped: true });
  });

  test(`fix round 1 (Neon P1C, ${label}): a rate-limited timer poll still records its backoff and tells the renderer`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    const project = await createConnectedFigmaProject(`Fix1 429 ${label}`);
    const poller = await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
    fetchHandler = recordingFetch(apiRequests, async () => figmaApiResponse(429, {}, { 'Retry-After': '120' }));
    rendererMessages.length = 0;
    resetFigmaRequestBudgetBeforeTick();
    poller.fn(...poller.args);
    await new Promise(resolve => originalSetTimeout(resolve, 400));
    const complete = rendererMessages.filter(message => message.channel === 'figma:scan-complete').pop();
    assert.ok(complete, 'the rate-limited poll lands');
    assert.equal(complete.data.rateLimited, true);
    assert.ok(complete.data.retryAt > Date.now());
  });

  test(`fix round 1 (Neon P1D, ${label}): watching again after a pause, the first unchanged poll lands`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    const project = await createConnectedFigmaProject(`Fix1 Rewatch ${label}`);
    await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
    await callIpc('projects:pause', project.id);
    rendererMessages.length = 0;
    await callIpc('projects:start-watching', project.id);
    await waitForRendererMessage('figma:scan-complete', message => message.data && message.data.projectId === project.id, 3000);
  });
}

async function waitForRendererMessage(channel, predicate = () => true, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (rendererMessages.some(message => message.channel === channel && predicate(message))) return;
    await new Promise(resolve => originalSetTimeout(resolve, 10));
  }
  assert.fail(`${channel} was sent`);
}

// Fable F2 / Neon M2: with everything imported, a package scan neither reads
// nor imports a link's fallback candidate key.
function twoCandidateFetch(apiRequests, documents) {
  return async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.hostname === 'cdn.figma.test') {
      return { ok: true, status: 200, buffer: async () => Buffer.from(`bytes ${url.pathname}`), json: async () => ({}) };
    }
    apiRequests.push(`${url.pathname}${url.search}`);
    for (const [key, ref] of Object.entries(documents)) {
      if (!ref) {
        if (url.pathname.startsWith(`/v1/files/${key}`)) return figmaApiResponse(404, {});
        continue;
      }
      if (url.pathname === `/v1/files/${key}/meta`) {
        return figmaApiResponse(200, { file: { name: `Doc ${key}`, version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
      }
      if (url.pathname === `/v1/files/${key}`) {
        return figmaApiResponse(200, { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One',
          children: [{ id: '2:1', type: 'RECTANGLE', name: `Photo ${ref}`, fills: [{ type: 'IMAGE', imageRef: ref }] }] }] } });
      }
      if (url.pathname === `/v1/files/${key}/images`) {
        return figmaApiResponse(200, { meta: { images: { [ref]: `https://cdn.figma.test/${ref}.png` } } });
      }
    }
    throw new Error(`Unexpected Figma API request: ${url.pathname}`);
  };
}

for (const fallbackReadable of [true, false]) {
  test(`fix round 1 (Fable D/E/F, fallback ${fallbackReadable ? 'readable' : '404'}): a package scan never reads or imports the fallback key`, async () => {
    storedFigmaToken = 'test-token';
    const apiRequests = [];
    useRealFigmaAutoTrackScan = true;
    fetchHandler = twoCandidateFetch(apiRequests, { CanonicalKey: 'img-canonical', PrototypeKey: fallbackReadable ? 'img-prototype' : null });
    const project = await callIpc('projects:create', `Fix1 Fallback ${fallbackReadable}`, 'branding', 'entire-file',
      'https://www.figma.com/proto/PrototypeKey/Preview?node-id=2-1&file-key=CanonicalKey');
    assert.ok(project && project.id);
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the primary key imports its asset');
    apiRequests.length = 0;
    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(scan.error, undefined);
    await new Promise(resolve => originalSetTimeout(resolve, 100));
    // (Discovery's version checks of both keys, as on base, are not reads.)
    assert.equal(apiRequests.includes('/v1/files/PrototypeKey'), false, `no read of the fallback key: ${JSON.stringify(apiRequests)}`);
    const after = await projectById(project.id);
    assert.equal(figmaAutoCount(after), 1);
    assert.deepEqual([...new Set(after.files.filter(file => file.source === 'figma-auto').map(file => file.figmaFileKey))], ['CanonicalKey']);
    await callIpc('projects:set-existing-assets-decision', project.id, 'include');
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal((review.files || []).length, 1, 'the review lists the resolved key\'s asset only');
  });
}

// Fix round 1 (Neon M3): a package scan refreshes an expired CDN URL with
// its own token and abort signal; a 429 there takes the rate-limit path and
// a 401 the auth path, never swallowed.  A poll's refresh 401 too.
function expiringUrlFetch(apiRequests, refreshAnswer) {
  let imageMaps = 0;
  return async (rawUrl, options = {}) => {
    const url = new URL(rawUrl);
    if (url.hostname === 'cdn.figma.test') {
      apiRequests.push(url.pathname);
      if (url.pathname === '/old-a.png') return figmaApiResponse(403, {});
      return { ok: true, status: 200, buffer: async () => Buffer.from(`bytes ${url.pathname}`), json: async () => ({}) };
    }
    const endpoint = figmaTestEndpoint(url);
    apiRequests.push(endpoint);
    // Every API request must carry the scan's token.
    const headers = options && options.headers ? options.headers : {};
    const sent = typeof headers.get === 'function' ? headers.get('X-Figma-Token') : headers['X-Figma-Token'];
    if (sent !== 'test-token') return figmaApiResponse(401, {});
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint === '/v1/files/FIG22') {
      return figmaApiResponse(200, { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One',
        children: [{ id: '2:1', type: 'RECTANGLE', name: 'Photo', fills: [{ type: 'IMAGE', imageRef: 'img-a' }] }] }] } });
    }
    if (endpoint === '/v1/files/FIG22/images') {
      imageMaps += 1;
      if (imageMaps === 1) return figmaApiResponse(200, { meta: { images: { 'img-a': 'https://cdn.figma.test/old-a.png' } } });
      return refreshAnswer();
    }
    throw new Error(`Unexpected Figma API request: ${endpoint}`);
  };
}

for (const [label, refreshAnswer] of [
  ['answered', () => figmaApiResponse(200, { meta: { images: { 'img-a': 'https://cdn.figma.test/new-a.png' } } })],
  ['rate limited', () => figmaApiResponse(429, {}, { 'Retry-After': '120' })],
  ['token rejected', () => figmaApiResponse(401, {})],
]) {
  test(`fix round 1 (Neon M3): a package scan's URL refresh, ${label}`, async () => {
    const apiRequests = [];
    useRealFigmaAutoTrackScan = true;
    fetchHandler = expiringUrlFetch(apiRequests, refreshAnswer);
    // No token at creation: establish empty baseline so the package scan runs
    // the eager asset download + expired-URL refresh path directly.
    storedFigmaToken = null;
    const project = await createLinkedFigmaProject(`Fix1 Refresh ${label}`);
    establishEmptyFigmaBaseline(project.id);
    apiRequests.length = 0;
    rendererMessages.length = 0;
    const scan = await callIpc('projects:pre-package-scan', project.id);
    const fresh = await projectById(project.id);
    assert.equal(apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22/images').length, 2, 'the read, then one refresh');
    if (label === 'answered') {
      assert.equal(scan.error, undefined);
      assert.equal(figmaAutoCount(fresh), 1);
      assert.ok(apiRequests.includes('/new-a.png'));
    } else if (label === 'rate limited') {
      assert.equal(typeof scan.error, 'string', 'the package is blocked');
      assert.ok(fresh.figmaSession.rateLimitRetryAt > Date.now(), 'the backoff is recorded');
      assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, 'rate-limited');
    } else {
      assert.equal(typeof scan.error, 'string', 'the package is blocked');
      assert.ok(rendererMessages.some(message => message.channel === 'figma:auth-error'), 'the renderer is told');
      assert.equal(fresh.figmaSession.trackedFiles[0].failureCategory, 'connection');
    }
  });
}

test('fix round 1 (Neon M3): a poll\'s URL refresh answered 401 stops polling and tells the renderer', async () => {
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = expiringUrlFetch(apiRequests, () => figmaApiResponse(401, {}));
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Fix1 Poll Refresh 401');
  establishEmptyFigmaBaseline(project.id);
  rendererMessages.length = 0;
  await callIpc('figma:scan-project', project.id);
  await waitForRendererMessage('figma:auth-error', message => message.data && message.data.projectId === project.id, 3000);
  assert.equal(figmaAutoCount(await projectById(project.id)), 0);
  assert.equal((await projectById(project.id)).figmaSession.trackedFiles[0].failureCategory, 'connection');
});

// ---------- PR-5 "Faster linking and loading feedback" ----------

function gatedFigmaLinkValidations() {
  const pending = [];
  let active = 0;
  let maxActive = 0;
  nextFigmaLinkValidation = (fileKey, scopeEntry, options) => new Promise((resolve, reject) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const entry = {
      fileKey,
      signal: options && options.signal,
      resolve: (value) => { active -= 1; resolve(value); },
      reject: (error) => { active -= 1; reject(error); },
    };
    pending.push(entry);
  });
  return {
    pending,
    get active() { return active; },
    get maxActive() { return maxActive; },
  };
}

const VERIFIED_PAGE_ONE = Object.freeze({
  valid: true,
  scope: { scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One', statusReason: null },
});

// Each project links a different file, so their checks do not join.
async function createLinkedProjectsWithoutToken(count) {
  storedFigmaToken = null;
  const projects = [];
  for (let index = 0; index < count; index++) {
    nextFigmaLinkValidation = VERIFIED_PAGE_ONE;
    const url = `https://www.figma.com/file/PRFIVE${index}/Brand-Cloud?page-id=1%3A1`;
    projects.push(await callIpc('projects:create', `PR5 linked ${index}`, 'branding', 'current-page', url));
  }
  // The first scan finds no token and marks each project.
  await new Promise(resolve => originalSetTimeout(resolve, 30));
  figmaLinkValidationCalls = [];
  return projects;
}

test('figma:connect returns once the token is stored; linked projects are checked in the background', async () => {
  const projects = await createLinkedProjectsWithoutToken(2);
  const gate = gatedFigmaLinkValidations();
  const connected = await callIpc('figma:connect', 'test-token');
  assert.equal(connected.success, true);
  await waitForCondition(() => gate.pending.length === 2, 'both background checks start');
  assert.equal(storedFigmaToken, 'test-token', 'the token is stored before any check finishes');
  assert.equal((await callIpc('figma:status')).linkChecksPending, 2);
  assert.equal(await getActiveFigmaPollerCount(), 0, 'polling waits for each check');
  for (const entry of gate.pending) entry.resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
  await waitForFigmaLinkChecksSettled();
  // Only one project watches at a time: the last one created.
  const watching = (await callIpc('projects:get-all')).filter(item => item.status === 'watching');
  assert.equal(watching.length, 1);
  assert.equal(watching[0].id, projects.at(-1).id);
  await waitForActiveFigmaPollerCount(1);
});

test('after connect at most three link checks run at once, and a failing check never rejects unhandled', async () => {
  await createLinkedProjectsWithoutToken(5);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const gate = gatedFigmaLinkValidations();
    assert.equal((await callIpc('figma:connect', 'test-token')).success, true);
    await waitForCondition(() => gate.pending.length === 3, 'three checks start at once');
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    assert.equal(gate.pending.length, 3, 'the fourth waits for a free slot');
    gate.pending[0].reject(new Error('synthetic validation crash'));
    await waitForCondition(() => gate.pending.length === 4, 'a finished check frees a slot');
    for (let index = 1; index < 5; index++) {
      await waitForCondition(() => gate.pending.length > index, `check ${index} starts`);
      gate.pending[index].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
    }
    await waitForFigmaLinkChecksSettled();
    assert.equal(gate.maxActive, 3);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('disconnect or a new connect during background checks cancels them, and they write nothing', async () => {
  const [project] = await createLinkedProjectsWithoutToken(1);
  const warningOf = async () => (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.sessionWarnings;
  assert.equal((await warningOf()).some(text => /Reconnect in Settings/.test(text)), true);

  // Disconnect while the check runs.
  let gate = gatedFigmaLinkValidations();
  assert.equal((await callIpc('figma:connect', 'first-token')).success, true);
  await waitForCondition(() => gate.pending.length === 1, 'the check starts');
  assert.equal((await callIpc('figma:disconnect')).success, true);
  assert.equal(gate.pending[0].signal.aborted, true, 'the cancel reaches the running check');
  gate.pending[0].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
  await waitForFigmaLinkChecksSettled();
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  assert.equal((await warningOf()).some(text => /Reconnect in Settings/.test(text)), true, 'a cancelled check clears nothing');
  assert.equal(await getActiveFigmaPollerCount(), 0, 'a cancelled check starts no polling');

  // A second connect while the first one's check runs: the old check is
  // cancelled and only the new one counts.
  gate = gatedFigmaLinkValidations();
  assert.equal((await callIpc('figma:connect', 'second-token')).success, true);
  await waitForCondition(() => gate.pending.length === 1, 'the second connect check starts');
  assert.equal((await callIpc('figma:connect', 'third-token')).success, true);
  await waitForCondition(() => gate.pending.length === 2, 'the third connect check starts');
  assert.equal(gate.pending[0].signal.aborted, true);
  assert.equal(gate.pending[1].signal.aborted, false);
  gate.pending[0].resolve({ valid: false, reason: 'access-denied' });
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  assert.equal(await getActiveFigmaPollerCount(), 0);
  gate.pending[1].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
  await waitForFigmaLinkChecksSettled();
  await waitForActiveFigmaPollerCount(1);
  assert.equal((await warningOf()).some(text => /Reconnect in Settings/.test(text)), false);
});

test('a background link check that ends after the account session changed writes nothing', async () => {
  await createLinkedProjectsWithoutToken(1);
  const gate = gatedFigmaLinkValidations();
  try {
    assert.equal((await callIpc('figma:connect', 'test-token')).success, true);
    await waitForCondition(() => gate.pending.length === 1, 'the check starts');
    // Cancelling a sign-in retires the account generation but keeps the
    // workspace (and the Figma connection) usable; watching resumes and its
    // own first scan starts Figma polling.
    await callIpcRaw('account:cancel');
    assert.equal(gate.pending[0].signal.aborted, false, 'the Figma connection itself did not change');
    await waitForActiveFigmaPollerCount(1);
    // The stale check now fails: under the old account generation it must
    // neither mark the project nor stop the current session's polling.
    gate.pending[0].resolve({ valid: false, reason: 'access-denied' });
    await waitForFigmaLinkChecksSettled();
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    assert.equal(await getActiveFigmaPollerCount(), 1, 'a check from the previous account generation changes nothing');
  } finally {
    restoreTestAccount();
  }
});

test('identical link checks join one request, which is aborted only when every caller has left', async () => {
  storedFigmaToken = 'test-token';
  const first = await callIpc('projects:create', 'PR5 join A', 'branding');
  const second = await callIpc('projects:create', 'PR5 join B', 'branding');
  const link = { action: 'replace', url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1', scopeMode: 'current-page' };
  figmaLinkValidationCalls = [];

  // Two callers, one request.
  let gate = gatedFigmaLinkValidations();
  const joinedA = callIpc('projects:set-figma-link', first.id, link);
  const joinedB = callIpc('projects:set-figma-link', second.id, link);
  await waitForCondition(() => gate.pending.length === 1, 'one check starts');
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  assert.equal(figmaLinkValidationCalls.length, 1, 'the second caller joins the first check');
  gate.pending[0].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
  assert.equal((await joinedA).success, true);
  assert.equal((await joinedB).success, true);

  // One caller times out: the check keeps running for the other.
  const previousSetTimeout = global.setTimeout;
  // The first caller's deadline fires only when the test says so.
  let firstDeadline = null;
  global.setTimeout = (callback, delay, ...args) => {
    const isDeadline = delay > 44_000 && delay <= 45_000;
    if (isDeadline && !firstDeadline) {
      firstDeadline = () => callback(...args);
      return originalSetTimeout(() => {}, delay);
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  try {
    gate = gatedFigmaLinkValidations();
    figmaLinkValidationCalls = [];
    const leaving = callIpc('projects:set-figma-link', first.id, { ...link, scopeMode: 'current-page', url: `${link.url}&node-id=1-1` });
    await waitForCondition(() => gate.pending.length === 1, 'the check starts');
    const staying = callIpc('projects:set-figma-link', second.id, { ...link, scopeMode: 'current-page', url: `${link.url}&node-id=1-1` });
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    assert.equal(figmaLinkValidationCalls.length, 1, 'the second caller joined');
    firstDeadline();
    assert.deepEqual(await leaving, { success: false, error: 'figma_slow_response' });
    assert.equal(gate.pending.length, 1, 'still one request');
    assert.equal(gate.pending[0].signal.aborted, false, 'a caller still waits, so the check runs on');
    gate.pending[0].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
    assert.equal((await staying).success, true);

    // Both callers leave: the check is aborted.
    global.setTimeout = (callback, delay, ...args) => originalSetTimeout(
      callback,
      delay > 44_000 && delay <= 45_000 ? 5 : delay,
      ...args
    );
    gate = gatedFigmaLinkValidations();
    const leaveA = callIpc('projects:set-figma-link', first.id, { ...link, url: `${link.url}&node-id=1-2` });
    const leaveB = callIpc('projects:set-figma-link', second.id, { ...link, url: `${link.url}&node-id=1-2` });
    assert.deepEqual(await leaveA, { success: false, error: 'figma_slow_response' });
    assert.deepEqual(await leaveB, { success: false, error: 'figma_slow_response' });
    assert.equal(gate.pending.length, 1);
    assert.equal(gate.pending[0].signal.aborted, true, 'the last caller out aborts the check');
    gate.pending[0].resolve({ valid: false, reason: 'timeout' });
  } finally {
    global.setTimeout = previousSetTimeout;
  }
});

test('a link check stores the page and version it resolved; a low seat still waits for Scan Now', async () => {
  // A low seat: a timer or the first scan never reads.  The row the link
  // check wrote (never read, a depth=1 version) must not turn that into a
  // silent retry or a "file updated" note.
  fakeStoreInstance.set('figmaRequestState', { rateLimitType: null, noMetaAt: null, noMetaCheckedAt: null });
  setFigmaTestRateLimitPolicy({ seat: 'low' });
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests);
  nextFigmaLinkValidation = {
    ...JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)),
    changeToken: { source: 'depth1', version: '6', touchedAt: '2026-12-01T09:00:00Z' },
  };
  try {
    const project = await createConnectedFigmaProject('PR5 Low Seat Preflight Row');
    await new Promise(resolve => originalSetTimeout(resolve, 60));
    assert.equal(apiRequests.includes('/v1/files/FIG22'), false, 'a low seat never reads on the first scan');
    const tracked = (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.trackedFiles[0];
    assert.equal(tracked.readDeferredReason, 'low-seat');
    assert.match(tracked.warning, /^Use Scan Now in Settings to read this Figma file/);
    // Scan Now still reads (and a link change would too).
    apiRequests.length = 0;
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), true);
  } finally {
    fakeStoreInstance.delete('figmaRequestState');
  }
});

test('figma:scan-progress carries counts only, at most once a second, and ends idle', async () => {
  const project = await createConnectedFigmaProject('PR5 Progress Payload');
  establishEmptyFigmaBaseline(project.id);
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  let release;
  const links = new Promise(resolve => { release = resolve; });
  const children = ['a', 'b', 'c'].map((suffix, index) => ({
    id: `2:${index}`, type: 'RECTANGLE', name: `Private Layer ${suffix}`, fills: [{ type: 'IMAGE', imageRef: `img-private-${suffix}` }],
  }));
  fetchHandler = metaAndDocument(apiRequests, {
    '/v1/files/FIG22': () => figmaApiResponse(200, { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [
      { id: '1:1', type: 'CANVAS', name: 'Private Page', children },
    ] } }),
    '/v1/files/FIG22/images': () => links.then(() => figmaApiResponse(200, { meta: { images: {
      'img-private-a': 'https://cdn.figma.example/a.png',
      'img-private-b': 'https://cdn.figma.example/b.png',
      'img-private-c': 'https://cdn.figma.example/c.png',
    } } })),
    // Slow downloads, so the throttled import counts are sent.  (Merged with
    // PR-4: downloads run four at a time, so each takes longer than one
    // throttle window instead of the three together.)
    '/a.png': () => new Promise(resolve => originalSetTimeout(() => resolve(figmaApiResponse(200, {})), 1600)),
    '/b.png': () => new Promise(resolve => originalSetTimeout(() => resolve(figmaApiResponse(200, {})), 1600)),
    '/c.png': () => new Promise(resolve => originalSetTimeout(() => resolve(figmaApiResponse(200, {})), 1600)),
  });
  await new Promise(resolve => originalSetTimeout(resolve, 1100));
  rendererMessages.length = 0;
  const scan = callIpc('figma:scan-project', project.id);
  try {
    assert.ok(await waitForRequest(apiRequests, '/v1/files/FIG22/images'));
    const discovery = () => rendererMessages.find(m => m.channel === 'figma:scan-progress' && m.data.phase === 'links');
    await waitForCondition(discovery, 'show scoped references before any link arrives', 3000);
    assert.equal(discovery().data.current, 3);
    assert.equal(discovery().data.total, null);
    assert.deepEqual(apiRequests, ['/v1/files/FIG22/meta', '/v1/files/FIG22', '/v1/files/FIG22/images']);
  } finally {
    release();
  }
  assert.equal((await scan).success, true);
  await waitForCondition(() => rendererMessages.some(message => (
    message.channel === 'figma:scan-progress' && message.data.phase === 'idle'
  )), 'the scan ends with idle', 6000);
  const progress = rendererMessages.filter(message => message.channel === 'figma:scan-progress').map(message => message.data);
  assert.ok(progress.length >= 2, JSON.stringify(progress));
  for (const payload of progress) {
    assert.deepEqual(Object.keys(payload).sort(), ['current', 'phase', 'projectId', 'retryAt', 'timestamp', 'total']);
    assert.equal(payload.projectId, project.id);
    assert.ok(['reading', 'links', 'importing', 'waiting', 'idle'].includes(payload.phase));
    for (const key of ['current', 'total', 'retryAt', 'timestamp']) {
      assert.ok(payload[key] === null || Number.isSafeInteger(payload[key]), `${key} is a count or a time`);
    }
  }
  const serialized = JSON.stringify(progress);
  for (const secret of ['FIG22', 'img-private', 'Private', 'https', 'figma.example', '2:0', '1:1', 'test-token']) {
    assert.equal(serialized.includes(secret), false, `progress must not carry ${secret}`);
  }
  assert.equal(progress[0].phase, 'reading');
  assert.equal(progress.at(-1).phase, 'idle');
  for (let index = 1; index < progress.length; index++) {
    assert.ok(progress[index].timestamp - progress[index - 1].timestamp >= 990,
      `messages are at least a second apart (${progress[index].timestamp - progress[index - 1].timestamp} ms)`);
  }
  const importing = progress.filter(payload => payload.phase === 'importing');
  assert.ok(importing.length >= 1, 'the import counts are sent');
  for (const payload of importing) {
    assert.equal(payload.total, 3);
    assert.ok(payload.current >= 0 && payload.current < 3);
  }
});

// ---------- PR-5 fix round 1 ----------

test('a background check for an old link changes nothing after the link was edited (Neon B2)', async () => {
  const [project] = await createLinkedProjectsWithoutToken(1);
  const gate = gatedFigmaLinkValidations();
  assert.equal((await callIpc('figma:connect', 'test-token')).success, true);
  await waitForCondition(() => gate.pending.length === 1, 'the background check of the old link starts');
  // The user replaces the link while that check runs; this check passes.
  nextFigmaLinkValidation = JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE));
  const relinked = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace', url: 'https://www.figma.com/file/NEWLINK5/Brand-Cloud?page-id=1%3A1', scopeMode: 'current-page',
  });
  assert.equal(relinked.success, true);
  await waitForActiveFigmaPollerCount(1);
  // The old link's check now fails: it must neither mark the new link nor
  // stop its polling.
  gate.pending[0].resolve({ valid: false, reason: 'access-denied' });
  await waitForFigmaLinkChecksSettled();
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  assert.equal(await getActiveFigmaPollerCount(), 1, 'the new link keeps polling');
  const tracked = (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.trackedFiles[0];
  assert.notEqual(tracked.statusReason, 'figma-connection-invalid', 'the new link is not marked "not connected"');
});

test('stopping polling or disconnecting clears a project\'s progress line (Neon medium)', async () => {
  const progressFor = (projectId) => rendererMessages
    .filter(message => message.channel === 'figma:scan-progress' && message.data.projectId === projectId)
    .map(message => message.data.phase);
  for (const ending of ['pause', 'disconnect', 'delete-all']) {
    const project = await createConnectedFigmaProject(`PR5 progress cleared on ${ending}`);
    nextFigmaScanResult = figmaRateLimitedScanResult(60_000, []);
    rendererMessages.length = 0;
    await callIpc('figma:scan-project', project.id);
    await waitForCondition(() => progressFor(project.id).includes('waiting'), 'the row shows a wait for Figma');
    assert.equal(progressFor(project.id).includes('idle'), false, 'a wait is not cleared by the scan ending');
    if (ending === 'pause') await callIpc('projects:pause', project.id);
    else if (ending === 'delete-all') await callIpc('projects:delete-all');
    else await callIpc('figma:disconnect');
    await waitForCondition(() => progressFor(project.id).at(-1) === 'idle', `${ending} clears the row`);
    // No trailing message arrives afterwards.
    const count = progressFor(project.id).length;
    await new Promise(resolve => originalSetTimeout(resolve, 1200));
    assert.equal(progressFor(project.id).length, count, 'no progress timer outlives the stop');
    await callIpc('projects:delete-all');
  }
});

// ---------- PR-5 fix round 2 ----------

test('a link edit that fails during a connect check does not throw away the check of the unchanged link (Fable N1)', async () => {
  const [project] = await createLinkedProjectsWithoutToken(1);
  const gate = gatedFigmaLinkValidations();
  assert.equal((await callIpc('figma:connect', 'test-token')).success, true);
  await waitForCondition(() => gate.pending.length === 1, 'the background check starts');
  const editing = callIpc('projects:set-figma-link', project.id, {
    action: 'replace', url: 'https://www.figma.com/file/NEWLINK6/Brand-Cloud?page-id=1%3A1', scopeMode: 'current-page',
  });
  await waitForCondition(() => gate.pending.length === 2, 'the edit check starts');
  // The connect check passes while the edit is still being checked: it
  // waits for the edit to decide.
  gate.pending[0].resolve(JSON.parse(JSON.stringify(VERIFIED_PAGE_ONE)));
  await new Promise(resolve => originalSetTimeout(resolve, 30));
  assert.equal((await callIpc('figma:status')).linkChecksPending, 1, 'the connect check waits for the edit');
  gate.pending[1].resolve({ valid: false, reason: 'access-denied' });
  const edited = await editing;
  assert.equal(edited.error, 'figma_file_unavailable');
  await waitForFigmaLinkChecksSettled();
  await new Promise(resolve => originalSetTimeout(resolve, 50));
  const stored = (await callIpc('projects:get-all')).find(item => item.id === project.id);
  assert.equal(stored.figmaTrackedFiles[0].key, 'PRFIVE0', 'the link is unchanged');
  const tracked = stored.figmaSession.trackedFiles[0];
  assert.notEqual(tracked.statusReason, 'figma-connection-invalid', 'the passing check clears "not connected"');
  await waitForActiveFigmaPollerCount(1);
});

// ---------- PR-7 "Shared Figma request scheduler" ----------

test('PR-7: recurring Figma polls come from one shared scheduler timer, removed on pause, delete and disconnect', async () => {
  const figmaIntervals = () => [...activeIntervalCallbacks.values()].filter(entry => entry.delay === 60000);
  const waitForSchedulerTimers = async (expected, message) => {
    await waitForCondition(() => figmaSchedulerTimers().length === expected, message);
  };
  const project = await createConnectedFigmaProject('PR-7 shared scheduler');
  await waitForSchedulerTimers(1, 'the watching project is registered');
  assert.equal(figmaIntervals().length, 0, 'no per-project 60 s interval');
  const delay = figmaSchedulerTimers()[0].delay;
  assert.ok(delay >= 54_000 && delay <= 66_000, `first poll due in ${delay} ms (60 s ± 10 %)`);

  await callIpc('projects:pause', project.id);
  await waitForSchedulerTimers(0, 'pause unregisters the project');

  assert.ok(await callIpc('projects:start-watching', project.id));
  await waitForSchedulerTimers(1, 'watching again registers it again');
  await callIpc('projects:delete', project.id);
  await waitForSchedulerTimers(0, 'delete unregisters the project');

  await createConnectedFigmaProject('PR-7 shared scheduler disconnect');
  await waitForSchedulerTimers(1, 'registered');
  assert.equal((await callIpc('figma:disconnect')).success, true);
  await waitForSchedulerTimers(0, 'disconnect clears the scheduler');
  assert.equal(await getActiveFigmaPollerCount(), 0);
});

test('PR-7: Scan Now and a link change read at once whatever the timer budget', async () => {
  const project = await createConnectedFigmaProject('PR-7 manual never waits');
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = metaAndDocument(apiRequests);
  // Far more Scan Nows than the conservative tier 1 budget (6 a minute).
  for (let index = 0; index < 9; index++) {
    apiRequests.length = 0;
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(apiRequests.includes('/v1/files/FIG22'), true, `Scan Now ${index + 1} reads`);
  }
  apiRequests.length = 0;
  const relinked = await callIpc('projects:set-figma-link', project.id, {
    action: 'replace', url: 'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1', scopeMode: 'current-page',
  });
  assert.equal(relinked.success, true);
  assert.equal(await waitForRequest(apiRequests, '/v1/files/FIG22'), true, 'the link change reads at once');
});

test('PR-7: quitting stops the shared scheduler', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const quit = mainSource.slice(mainSource.indexOf("app.on('before-quit'"), mainSource.indexOf("app.on('before-quit'") + 3000);
  assert.match(quit, /figmaRequestScheduler\.stop\(\);/);
  assert.equal(/setInterval\(\(\) => \{\s*pollFigmaForProject\(/.test(mainSource), false, 'no per-project Figma interval remains');
});

// ---------- PR-7 fix round 1 ----------

test('B3/P4: reconnecting re-arms watching projects; the same Figma identity keeps an active cooldown; another is not held by it', async () => {
  nextFigmaTokenVerification = { valid: true, identity: 'a0a0a0a0a0a0a0a1' };
  assert.equal((await callIpc('figma:connect', 'token-A')).success, true);
  const project = await createConnectedFigmaProject('PR-7 reconnect');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'the project is registered');
  // A server cooldown of identity A (as a 429 records it).
  setFigmaTestRateLimitPolicy({ identity: 'a0a0a0a0a0a0a0a1', cooldowns: { unknown: Date.now() + 20 * 60_000 } });

  // The same identity reconnects: the cooldown stays, and the project is
  // due when it ends (not stranded, not early).
  assert.equal((await callIpc('figma:connect', 'token-A2')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.ok(readTestQuotaIdentity('a0a0a0a0a0a0a0a1').cooldowns.unknown > Date.now());
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 're-armed');
  assert.ok(figmaSchedulerTimers()[0].delay >= 19 * 60_000, `due after the cooldown (${figmaSchedulerTimers()[0].delay} ms)`);

  // Another identity: not held, due at the base interval; A's wait stays A's.
  nextFigmaTokenVerification = { valid: true, identity: 'b0b0b0b0b0b0b0b2' };
  assert.equal((await callIpc('figma:connect', 'token-B')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.deepEqual(readTestQuotaIdentity('b0b0b0b0b0b0b0b2').cooldowns, {});
  assert.ok(readTestQuotaIdentity('a0a0a0a0a0a0a0a1').cooldowns.unknown > Date.now(), 'B does not clear A (B-R1)');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 're-armed');
  const delay = figmaSchedulerTimers()[0].delay;
  assert.ok(delay >= 54_000 && delay <= 66_000, `due at the base interval (${delay} ms)`);
  void project;
});

// ---------- PR-7 fix round 2 ----------

test('Neon B2: a same-identity reconnect during a cooldown sends no link check and leaves the project polling', async () => {
  nextFigmaTokenVerification = { valid: true, identity: 'c0c0c0c0c0c0c0c1' };
  assert.equal((await callIpc('figma:connect', 'token-C')).success, true);
  const project = await createConnectedFigmaProject('PR-7 r2 reconnect during cooldown');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'the project is registered');
  setFigmaTestRateLimitPolicy({ identity: 'c0c0c0c0c0c0c0c1', cooldowns: { unknown: Date.now() + 20 * 60_000 } });
  // Figma would refuse a check now.
  nextFigmaLinkValidation = () => ({ valid: false, reason: 'rate-limited' });
  figmaLinkValidationCalls = [];
  assert.equal((await callIpc('figma:connect', 'token-C2')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.deepEqual(figmaLinkValidationCalls, [], 'no link check is sent during the cooldown');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'still registered');
  assert.ok(figmaSchedulerTimers()[0].delay >= 19 * 60_000, `due when the cooldown ends (${figmaSchedulerTimers()[0].delay} ms)`);
  const tracked = (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.trackedFiles[0];
  assert.equal(tracked.statusReason, 'figma-current-page-rate-limited', 'it shows the wait, not "not connected"');
});

test('Neon B2 / Fable F5: a link check is not sent while Figma asked Crate to wait', async () => {
  setFigmaTestRateLimitPolicy({ cooldowns: { unknown: Date.now() + 20 * 60_000 } });
  figmaLinkValidationCalls = [];
  const result = await callIpc(
    'projects:create',
    'PR-7 r2 link check during cooldown',
    'branding',
    'current-page',
    'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1'
  );
  assert.deepEqual(result, { error: 'figma_rate_limited' });
  assert.deepEqual(figmaLinkValidationCalls, [], 'nothing is sent');
});

test('C4: a 429 with no Retry-After holds the identity for the default wait; no link check on a same-identity reconnect', async () => {
  nextFigmaTokenVerification = { valid: true, identity: 'c0c0c0c0c0c0c0c2' };
  assert.equal((await callIpc('figma:connect', 'token-G')).success, true);
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async () => figmaApiResponse(429, {});
  const project = await createConnectedFigmaProject('PR-7 r2 project backoff');
  await callIpc('figma:scan-project', project.id);
  const wait = readTestQuotaIdentity('c0c0c0c0c0c0c0c2').cooldowns.unknown;
  assert.ok(wait > Date.now() + 9 * 60_000 && wait <= Date.now() + 10 * 60_000, 'the identity waits the 10-minute default');
  figmaLinkValidationCalls = [];
  assert.equal((await callIpc('figma:connect', 'token-G2')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.deepEqual(figmaLinkValidationCalls, [], 'no link check while it waits');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'still registered');
});

test('Neon B2: a 429 on a connect link check never stops polling: the project waits, then polls again', async () => {
  const project = await createConnectedFigmaProject('PR-7 r2 link check 429');
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'the project is registered');
  // After a disconnect nothing polls; the reconnect's check gets a 429.
  await callIpc('figma:disconnect');
  assert.equal(figmaSchedulerTimers().length, 0);
  nextFigmaLinkValidation = () => ({ valid: false, reason: 'rate-limited' });
  assert.equal((await callIpc('figma:connect', 'token-D')).success, true);
  await waitForFigmaLinkChecksSettled();
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'the project is registered again');
  // Its next poll waits for the end of the wait; nothing is sent before.
  figmaLinkValidationCalls = [];
  const armed = figmaSchedulerTimers()[0];
  armed.fn(...armed.args);
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 're-armed');
  assert.ok(figmaSchedulerTimers()[0].delay >= 9 * 60_000, `due when the wait ends (${figmaSchedulerTimers()[0].delay} ms)`);
  assert.deepEqual(figmaLinkValidationCalls, []);
  const tracked = (await callIpc('projects:get-all')).find(item => item.id === project.id).figmaSession.trackedFiles[0];
  assert.equal(tracked.statusReason, 'figma-current-page-rate-limited');
  assert.doesNotMatch(tracked.warning || '', /not connected/);
});

// ---------- PR-7 fix round 3 ----------

// Identity A, one project on FIG22 with 5 full reads this month, then a
// genuine 429 (Starter plan, View seat, 20 minutes).  Returns what was sent.
async function holdIdentityWithRealRetryAfter(identity, name) {
  nextFigmaTokenVerification = { valid: true, identity };
  assert.equal((await callIpc('figma:connect', `token-${identity}`)).success, true);
  setFigmaTestRateLimitPolicy({ identity, monthlyFiles: { FIG22: 5 } });
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  let limited = true;
  fetchHandler = async (rawUrl) => {
    const endpoint = figmaTestEndpoint(new URL(rawUrl));
    apiRequests.push(endpoint);
    if (limited) {
      return figmaApiResponse(429, {}, { 'Retry-After': '1200', 'X-Figma-Plan-Tier': 'starter', 'X-Figma-Rate-Limit-Type': 'low' });
    }
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    return figmaApiResponse(200, { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [] }] } });
  };
  const project = await createConnectedFigmaProject(name);
  await callIpc('figma:scan-project', project.id);
  const record = readTestQuotaIdentity(identity);
  assert.ok(record.cooldowns.starter > Date.now() + 15 * 60_000, 'the 429 holds identity A');
  assert.equal(readTestQuotaRecords().files[testQuotaHash('file', 'FIG22')].plan, 'starter');
  limited = false;
  apiRequests.length = 0;
  return { project, apiRequests };
}

function assertIdentityStillHeld(identity, apiRequests, label) {
  const record = readTestQuotaIdentity(identity);
  assert.ok(record && record.cooldowns.starter > Date.now() + 15 * 60_000, `${label}: the wait is kept`);
  assert.equal(record.monthly.files[testQuotaHash('file', 'FIG22')], 5, `${label}: the month's count is kept`);
  assert.deepEqual(apiRequests, [], `${label}: nothing is sent during the wait`);
}

test('B-R1 (a, b): a disconnect and reconnect, or a new token, of the same identity keep its wait and counts', async () => {
  const { project, apiRequests } = await holdIdentityWithRealRetryAfter('a1a1a1a1a1a1a1a1', 'PR-7 r3 B-R1 ab');
  await callIpc('figma:disconnect');
  nextFigmaTokenVerification = { valid: true, identity: 'a1a1a1a1a1a1a1a1' };
  assert.equal((await callIpc('figma:connect', 'same-token')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.equal((await callIpc('figma:scan-project', project.id)).rateLimited, true);
  assertIdentityStillHeld('a1a1a1a1a1a1a1a1', apiRequests, '(a)');
  assert.equal((await callIpc('figma:connect', 'new-token')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.equal((await callIpc('figma:scan-project', project.id)).rateLimited, true);
  assertIdentityStillHeld('a1a1a1a1a1a1a1a1', apiRequests, '(b)');
});

test('B-R1 (c, d) and B-R2: a Crate sign-out or account switch keeps the wait and counts, before and after the reconnect', async () => {
  for (const [label, leave] of [
    ['(c) sign-out', () => {
      testAccountSession.invalidate();
      testAccountSession.accessToken = null;
      testAccountSession.publish('signed_out', '', null);
    }],
    ['(d) account switch', () => testAccountSession.publish('signed_in', '', { id: 'another-test-account' })],
  ]) {
    const identity = label.startsWith('(c)') ? 'c3c3c3c3c3c3c3c3' : 'd4d4d4d4d4d4d4d4';
    const { project, apiRequests } = await holdIdentityWithRealRetryAfter(identity, `PR-7 r3 B-R1 ${label}`);
    try {
      leave();
    } finally {
      restoreTestAccount();
    }
    assertIdentityStillHeld(identity, apiRequests, `${label}, before the reconnect`);
    // A second project on the same file, before any reconnect: refused.
    figmaLinkValidationCalls = [];
    const second = await callIpc('projects:create', `PR-7 r3 second ${label}`, 'branding', 'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1');
    assert.deepEqual(second, { error: 'figma_rate_limited' }, `${label}: a second project's link check waits`);
    assert.deepEqual(figmaLinkValidationCalls, []);
    nextFigmaTokenVerification = { valid: true, identity };
    assert.equal((await callIpc('figma:connect', `token-again-${identity}`)).success, true);
    await waitForFigmaLinkChecksSettled();
    assert.equal((await callIpc('figma:scan-project', project.id)).rateLimited, true);
    assertIdentityStillHeld(identity, apiRequests, `${label}, after the reconnect`);
    // B-R2: deleting the project and linking the file again does not escape
    // the plan's wait.
    await callIpc('projects:delete', project.id);
    figmaLinkValidationCalls = [];
    const relinked = await callIpc('projects:create', `PR-7 r3 relink ${label}`, 'branding', 'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?page-id=1%3A1');
    assert.deepEqual(relinked, { error: 'figma_rate_limited' }, `${label}: a relink waits for the Starter wait`);
    assert.deepEqual(figmaLinkValidationCalls, []);
    assertIdentityStillHeld(identity, apiRequests, `${label}, after delete and relink`);
    await callIpc('projects:delete-all');
  }
});

test('B-R1 (e): identity A, then B, then A: B is not held and clears nothing; A is held again', async () => {
  const { project, apiRequests } = await holdIdentityWithRealRetryAfter('e5e5e5e5e5e5e5e5', 'PR-7 r3 B-R1 e');
  nextFigmaTokenVerification = { valid: true, identity: 'e6e6e6e6e6e6e6e6' };
  assert.equal((await callIpc('figma:connect', 'token-B')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true, 'B is not held by A\'s wait');
  assert.ok(apiRequests.includes('/v1/files/FIG22/meta'));
  apiRequests.length = 0;
  nextFigmaTokenVerification = { valid: true, identity: 'e5e5e5e5e5e5e5e5' };
  assert.equal((await callIpc('figma:connect', 'token-A-again')).success, true);
  await waitForFigmaLinkChecksSettled();
  assert.equal((await callIpc('figma:scan-project', project.id)).rateLimited, true);
  assertIdentityStillHeld('e5e5e5e5e5e5e5e5', apiRequests, '(e)');
});

// Route B r2 (D-5, approved; #384 fix c1 MF-3): every connect purges stored
// scan state, as shipped, the same identity included.  A connect still sends
// no tier 1 request; each linked file then asks for Scan Now, which reads it.
test('D-5: the same identity reconnecting, or signing in again, sends no tier 1 request; the purged file asks for Scan Now, which reads it again', async () => {
  nextFigmaTokenVerification = { valid: true, identity: 'f7f7f7f7f7f7f7f7' };
  assert.equal((await callIpc('figma:connect', 'token-F')).success, true);
  const apiRequests = [];
  useRealFigmaAutoTrackScan = true;
  fetchHandler = async (rawUrl) => {
    const endpoint = figmaTestEndpoint(new URL(rawUrl));
    apiRequests.push(endpoint);
    if (endpoint === '/v1/files/FIG22/meta') {
      return figmaApiResponse(200, { file: { name: 'Brand Cloud', version: '7', last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    return figmaApiResponse(200, { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One', children: [] }] } });
  };
  const project = await createConnectedFigmaProject('PR-7 r3 D3');
  // The first scan of the new link has finished (it registers the poller).
  await waitForCondition(() => figmaSchedulerTimers().length === 1, 'the first scan finished');
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const tier1 = () => apiRequests.filter(endpoint => endpoint.startsWith('/v1/files/FIG22') && !endpoint.endsWith('/meta'));
  assert.ok(tier1().length >= 1, 'Scan Now read the file');
  for (const step of ['disconnect and reconnect', 'new token', 'sign-out and sign-in']) {
    apiRequests.length = 0;
    if (step === 'disconnect and reconnect') await callIpc('figma:disconnect');
    if (step === 'sign-out and sign-in') {
      try {
        testAccountSession.invalidate();
        testAccountSession.accessToken = null;
        testAccountSession.publish('signed_out', '', null);
      } finally {
        restoreTestAccount();
      }
    }
    nextFigmaTokenVerification = { valid: true, identity: 'f7f7f7f7f7f7f7f7' };
    assert.equal((await callIpc('figma:connect', `token-${step}`)).success, true);
    await waitForFigmaLinkChecksSettled();
    await new Promise(resolve => originalSetTimeout(resolve, 100));
    assert.deepEqual(tier1(), [], `${step}: no tier 1 request`);
    if (step !== 'sign-out and sign-in') {
      // D-5: nothing stored survives the connect, so the restarted
      // (background) poll asks for Scan Now instead of reusing a result.
      resetFigmaRequestBudgetBeforeTick();
      await fireFigmaPollTimerAndSettle(apiRequests);
      assert.deepEqual(tier1(), [], `${step}: the restarted poll sends no tier 1 request either`);
      const trackedNow = () => fakeStoreInstance.data.projects.find(item => item.id === project.id).figmaSession.trackedFiles[0];
      await waitForCondition(() => /Use Scan Now/.test(trackedNow().warning || ''), `${step}: the purged file asks for Scan Now`);
      apiRequests.length = 0;
      assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
      assert.ok(tier1().length >= 1, `${step}: Scan Now reads the file again`);
    }
  }
  void project;
});

test('B-R4 / C7 + #384 r2 D-20: a connect checks every file with /meta only, at any estimate, open or not', async () => {
  const project = await createConnectedFigmaProject('PR-7 r3 connect checks');
  const reconnectChecks = async () => {
    await callIpc('figma:disconnect');
    figmaLinkValidationCalls = [];
    nextFigmaTokenVerification = { valid: true, identity: testFigmaIdentity };
    assert.equal((await callIpc('figma:connect', 'token-checks')).success, true);
    await waitForFigmaLinkChecksSettled();
    return figmaLinkValidationCalls.map(call => call.scopeEntry && call.scopeEntry.scopeMode);
  };
  const cases = [
    ['unknown', {}],
    ['capped, 3 left', { plans: { FIG22: 'starter' }, monthlyFiles: { FIG22: 3 } }],
    ['capped, 0 left', { plans: { FIG22: 'starter' }, monthlyFiles: { FIG22: 6 } }],
    ['View seat', { seat: 'low', plans: { FIG22: 'pro' } }],
  ];
  for (const [label, policy] of cases) {
    setFigmaTestRateLimitPolicy(policy);
    assert.deepEqual(await reconnectChecks(), ['entire-file'], `${label}: /meta only`);
  }
  // #384 Route B r2 (C1 rule 5, D-20, approved): an open file too is
  // checked with /meta only; the connect check never reads a page.
  openFigmaTier1ForTests();
  assert.deepEqual(await reconnectChecks(), ['entire-file'], 'open: /meta only as well (r2)');
  void project;
});

test('D4 / Y11: delete, delete-all and a Figma disconnect keep the rate-limit records; nothing in them is a raw key', async () => {
  const first = await createConnectedFigmaProject('PR-7 r3 keep first');
  setFigmaTestRateLimitPolicy({
    seat: 'low', plans: { FIG22: 'starter' }, monthlyFiles: { FIG22: 2 },
    cooldowns: { starter: Date.now() + 20 * 60_000 },
  });
  const before = JSON.stringify(readTestQuotaRecords());
  await callIpc('projects:delete', first.id);
  await callIpc('projects:delete-all');
  await callIpc('figma:disconnect');
  assert.equal(JSON.stringify(readTestQuotaRecords()), before, 'cooldowns, plans, seats and counts are kept');
  for (const raw of ['FIG22', testFigmaIdentity === null ? 'none' : 'Brand-Cloud', 'test-token', '@']) {
    assert.equal(before.includes(raw), false, `the records hold no ${raw}`);
  }
});

test('D1: there is no Reset action for Figma usage', () => {
  for (const channel of ipcHandlers.keys()) assert.doesNotMatch(channel, /reset/i, channel);
  const rendererSources = ['renderer/index.html', 'renderer/app.js', 'preload.js']
    .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
  assert.doesNotMatch(rendererSources, /usage history|Reset Figma/i);
});

// ---------- PR-4 fix round 2 (Fable N1): the page lock after watching again ----------
// Regression tests from the delta review r2 probe (hosted CI run 47018435843
// confirmed N1 at c3f5b2b: both "after a package scan" tests failed, both
// controls passed).  After a package scan in the same app run, watching
// again rebuilds the Figma session without a resolved page; the first
// unchanged poll must restore the stored page lock (an `unchanged` decision
// is made against the live version with a complete row).

function n1NodeLinkFigmaFetch(apiRequests, state) {
  const base = lowSeatFigmaFetch(apiRequests, state);
  return async (rawUrl, options) => {
    const url = new URL(rawUrl);
    // A page list, in case the link check or the version fallback asks for it.
    if (url.hostname !== 'cdn.figma.test' && `${url.pathname}${url.search}` === '/v1/files/FIG22?depth=1') {
      apiRequests.push('/v1/files/FIG22?depth=1');
      return figmaApiResponse(200, {
        version: state.version,
        document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page One' }] },
      });
    }
    return base(rawUrl, options);
  };
}

for (const withPackageScan of [false, true]) {
  const label = withPackageScan ? 'after a package scan' : 'control';

  // Probe 1: the existing P1D fixture (a page-id link).  The session rebuild
  // locks the page from the link itself, so only the page NAME shows the
  // missing replay.
  test(`PR-4 fix round 2 (Fable N1, ${label}): watching again, the first unchanged poll restores the stored page name`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = lowSeatFigmaFetch(apiRequests, state);
    const project = await createConnectedFigmaProject(`N1 Rewatch Name ${label}`);
    await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    assert.equal((await projectById(project.id)).figmaSession.trackedFiles[0].lockedPageName, 'Page One',
      'fixture: the first read names the locked page');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
    await callIpc('projects:pause', project.id);
    const documentReads = () => apiRequests.filter(endpoint => endpoint === '/v1/files/FIG22').length;
    const readsBefore = documentReads();
    rendererMessages.length = 0;
    await callIpc('projects:start-watching', project.id);
    await waitForRendererMessage('figma:scan-complete', message => message.data && message.data.projectId === project.id, 3000);
    await new Promise(resolve => originalSetTimeout(resolve, 150));
    assert.equal(documentReads(), readsBefore, 'fixture: the poll after watching again read nothing');
    const tracked = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.equal(tracked.lockedPageName, 'Page One', 'the stored page name is back after the first unchanged poll');
  });

  // Probe 2: a node link (no page-id).  The session rebuild leaves the page
  // "pending", so the missing replay leaves the file without a lock.
  test(`PR-4 fix round 2 (Fable N1, node link, ${label}): watching again with a node link, the first unchanged poll restores the page lock and the file reads as ready`, async () => {
    const apiRequests = [];
    const state = { version: '7', images: ['img-a'], metaGate: null, imagesGate: null };
    useRealFigmaAutoTrackScan = true;
    fetchHandler = n1NodeLinkFigmaFetch(apiRequests, state);
    storedFigmaToken = 'test-token';
    const project = await callIpc('projects:create', `N1 Rewatch Lock ${label}`, 'branding', 'current-page',
      'https://www.figma.com/file/FIG22/Brand-Cloud?node-id=1-1');
    assert.ok(project && project.id);
    await new Promise(resolve => originalSetTimeout(resolve, 20));
    await waitForFigmaPollTimer();
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    await waitForProject(project.id, item => figmaAutoCount(item) === 1, 'the first read imports its asset');
    const first = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.deepEqual({ lockStatus: first.lockStatus, lockedPageId: first.lockedPageId },
      { lockStatus: 'locked', lockedPageId: '1:1' }, 'fixture: the first read locks the page');
    if (withPackageScan) assert.equal((await callIpc('projects:pre-package-scan', project.id)).error, undefined);
    await callIpc('projects:pause', project.id);
    rendererMessages.length = 0;
    await callIpc('projects:start-watching', project.id);
    await waitForRendererMessage('figma:scan-complete', message => message.data && message.data.projectId === project.id, 3000);
    await new Promise(resolve => originalSetTimeout(resolve, 150));
    const tracked = (await projectById(project.id)).figmaSession.trackedFiles[0];
    const workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.deepEqual({
      lockStatus: tracked.lockStatus,
      lockedPageId: tracked.lockedPageId,
      status: workspace.trackedFigmaFiles[0].figmaScanStatus,
    }, { lockStatus: 'locked', lockedPageId: '1:1', status: 'ready' });
  });
}

// ---------- PR-4 fix round 4 (Astra R3) ----------
// Regression tests from Astra's round-3 probes (hosted probe PR #390, run
// 47032924877: both failed on 41a1e69).  1. A timer poll that observed
// version 7 before a version 8 package read failed lands after it: its
// unchanged entry must not put the old page lock back.  2. While the first
// Figma import is still pending, Package Review issues no usable token for
// its rows; once it completes, the Existing Assets choice is required.


test('PR-4 fix round 4 (Astra R3): a delayed unchanged poll preserves the later failed package page lock', async () => {
  const project = await createConnectedFigmaProject('Synthetic page revision');
  const poller = await waitForFigmaPollTimer();
  const state = { version: '7', images: ['img-a'] };
  const requests = [];
  useRealFigmaAutoTrackScan = true;
  const baseFetch = lowSeatFigmaFetch(requests, state);
  fetchHandler = baseFetch;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await waitForProject(project.id, p => figmaAutoCount(p) === 1 &&
    Number.isSafeInteger(p.figmaAssetBaselineEstablishedAt), 'version 7 was imported');
  let captured = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  fetchHandler = async (rawUrl, options) => {
    const endpoint = figmaTestEndpoint(new URL(rawUrl));
    if (!captured && endpoint === '/v1/files/FIG22/meta') {
      const response = await baseFetch(rawUrl, options);
      captured = true;
      await gate;
      return response;
    }
    if (state.version === '8' && endpoint === '/v1/files/FIG22') {
      requests.push(endpoint);
      return figmaApiResponse(404, {});
    }
    return baseFetch(rawUrl, options);
  };
  try {
    poller.fn(...poller.args);
    await waitForCondition(() => captured, 'the timer has its version 7 response', 3000);
    state.version = '8';
    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(typeof scan.error, 'string', 'the newer package read failed closed');
    const latest = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.equal(latest.lockStatus, 'unresolved', 'the package read cleared the lock');
    const documentReads = requests.filter(p => p === '/v1/files/FIG22').length;
    rendererMessages.length = 0;
    release();
    await waitForRendererMessage('figma:scan-complete', m => m.data?.projectId === project.id, 5000);
    assert.equal(requests.filter(p => p === '/v1/files/FIG22').length, documentReads,
      'the delayed timer used the stored result');
    const final = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.equal(final.lockStatus, latest.lockStatus, 'the newer unresolved lock must survive');
    assert.equal(final.lockedPageId, null);
    // Fix round 4b: the newer failed read's result stands too, never the old success.
    assert.equal(final.fileFetchStatus, latest.fileFetchStatus, 'the newer read status stands');
    assert.notEqual(final.fileFetchStatus, 'success');
    assert.equal(final.fileFetchFailureReason, latest.fileFetchFailureReason, 'the newer failure reason stands');
    assert.equal(final.warning, latest.warning, 'the newer warning stands');
  } finally {
    release();
  }
});

test('PR-4 fix round 4 (Astra R3): Package Review cannot authorize first-import rows before the existing-assets choice', async () => {
  // PR #385 (run 348): a first import is staged privately and published by
  // one release.  While the import read runs nothing of it is published and no
  // review authorizes it; after its release the choice is required.
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic first import');
  nextFigmaScanResult = existingDecisionSnapshot(26);
  const previousDelay = figmaScanDelayMs;
  figmaScanDelayMs = 200;
  const scan = callIpc('figma:scan-project', project.id);
  let review;
  try {
    await waitForCondition(() => globalThis.__crateTestFigmaFirstImportRunning(project.id), 'the first import is running', 3000);
    const during = await projectById(project.id);
    assert.equal(figmaAutoCount(during), 0, 'nothing of the running first import is published');
    assert.equal(Number.isSafeInteger(during.figmaAssetBaselineEstablishedAt), false);
    review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.ok(!(review.materializable === true && typeof review.token === 'string'),
      'Package Review issued a usable token before the first existing-assets choice');
  } finally {
    figmaScanDelayMs = previousDelay;
    if (typeof review?.token === 'string') await callIpcRaw('projects:package-review-closed', project.id, review.token);
    await scan;
  }
  const decided = await waitForProject(project.id, p => p.assetBaseline?.status === 'decision-required',
    'the full first scan requires a choice');
  assert.equal(figmaAutoCount(decided), 26, 'the release published every row at once');
  assert.ok(decided.files.some(file => file.source === 'figma-auto' && file.assetOrigin === 'existing'));
  assert.equal((await callIpcRaw('projects:prepare-package-review', project.id)).error, 'asset_baseline_decision_required');
});

// ---------- PR-4 structural round (Bryant, 2026-12-03) ----------
// Regressions from Sol's and Astra's round-4 probes (pr4/review/r4/), and
// the first-import invariant they share: rows a first Figma import writes
// are provisional until that import's tail, and never authorize a Package
// Review however the import ended.  A newer authoritative scan's files are
// never written again from an older job's late downloads.

async function waitForProjectWithin(projectId, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const project = await projectById(projectId);
    if (project && predicate(project)) return project;
    await new Promise(resolve => originalSetTimeout(resolve, 20));
  }
  const project = await projectById(projectId);
  assert.ok(project && predicate(project), message);
  return project;
}

test('PR-4 structural round (Sol r4): a paused first import keeps its rows provisional, and resuming finalizes them', async () => {
  // PR #385 (run 348): the SFI equivalent.  Pausing a first import discards
  // its private stage (Bryant's rule: nothing was shown, nothing remains);
  // resuming watching starts no background import; the user's next Scan Now
  // imports everything in one release and asks for the choice.  The safety
  // assertions (no review authorized by an interrupted first import; the
  // choice before any review) are unchanged.
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic paused first import');
  nextFigmaScanResult = existingDecisionSnapshot(26);
  const previousDelay = figmaScanDelayMs;
  figmaScanDelayMs = 200;
  let review;
  const scan = callIpc('figma:scan-project', project.id);
  try {
    await waitForCondition(() => globalThis.__crateTestFigmaFirstImportRunning(project.id), 'the first import is running', 3000);
    const running = await projectById(project.id);
    assert.equal(figmaAutoCount(running), 0, 'a running first import publishes nothing');
    assert.equal(Number.isSafeInteger(running.figmaAssetBaselineEstablishedAt), false);

    await callIpc('projects:pause', project.id);
    figmaScanDelayMs = previousDelay;
    await scan;

    const paused = await projectById(project.id);
    assert.equal(paused.status, 'paused');
    assert.equal(figmaAutoCount(paused), 0, 'pausing discards the private stage');
    assert.equal(paused.figmaFirstImportPendingAt, undefined, 'no provisional record is ever written');
    assert.equal(paused.assetBaseline?.decision ?? null, null);

    review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal((review?.files || []).length, 0,
      'an interrupted first import leaves no row a Package Review could authorize');
  } finally {
    figmaScanDelayMs = previousDelay;
    await scan;
    if (typeof review?.token === 'string') await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }

  // Resume watching: no background import starts.
  const readsBefore = figmaScanInvocationCount;
  await callIpc('projects:start-watching', project.id);
  await new Promise(resolve => originalSetTimeout(resolve, 100));
  assert.equal(figmaScanInvocationCount, readsBefore, 'resuming watching never imports a first import');
  assert.equal(figmaAutoCount(await projectById(project.id)), 0);
  // Scan Now imports everything in one release and asks for the choice.
  await callIpc('figma:scan-project', project.id);
  const resumed = await waitForProjectWithin(project.id, p => p.assetBaseline?.status === 'decision-required',
    'the explicit import completes and asks for the Existing Assets choice', 5000);
  assert.equal(figmaAutoCount(resumed), 26);
  assert.equal(resumed.figmaFirstImportPendingAt, undefined, 'no longer provisional');
  assert.equal(Number.isSafeInteger(resumed.figmaAssetBaselineEstablishedAt), true);
  assert.equal((await callIpcRaw('projects:prepare-package-review', project.id)).error, 'asset_baseline_decision_required');
});

test('PR-4 structural round (Astra r4 H1): a successful first import held before its tail cannot authorize its rows', async () => {
  // PR #385 (run 348): the SFI equivalent of "rows written, tail not landed"
  // is the release committed with its after-commit effects (the Existing
  // Assets choice) still owed.  A review that starts right at the release
  // (the same turn) must not authorize the rows; the choice follows.
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic final row');
  nextFigmaScanResult = existingDecisionSnapshot(1);
  setDistinctDecisionFigmaDownloadResponse();

  let resumePreparation;
  const gate = new Promise(resolve => { resumePreparation = resolve; });
  globalThis.__crateTestReviewLocatorWait = id => (id === project.id ? gate : undefined);
  const priorLog = console.log;
  let scheduled = false;
  let reviewPromise;
  let review;
  let atRelease = null;
  try {
    console.log = (...args) => {
      priorLog(...args);
      const line = String(args[0]);
      if (!scheduled && line.includes('import release (first-import): rows=1') && line.includes('outcome=committed')) {
        scheduled = true;
        // The release has committed; its effects run in a later turn.
        atRelease = fakeStoreInstance.data.projects.find(item => item.id === project.id);
        atRelease = atRelease ? JSON.parse(JSON.stringify(atRelease)) : null;
        queueMicrotask(() => { reviewPromise = callIpcRaw('projects:prepare-package-review', project.id); });
      }
    };
    const scan = await callIpc('figma:scan-project', project.id);
    assert.equal(scan.success, true);
    assert.ok(reviewPromise, 'the review started at the release');
    assert.ok(atRelease, 'the committed project was read at the release');
    assert.equal(atRelease.files.filter(f => f.source === 'figma-auto').length, 1);
    assert.equal(atRelease.files.find(f => f.source === 'figma-auto').assetOrigin, 'existing');
    assert.ok(Number.isSafeInteger(atRelease.figmaFirstImportEffectsPendingAt), 'the effects had not run');
    resumePreparation();
    review = await reviewPromise;
    assert.ok(!(review.materializable === true && typeof review.token === 'string'),
      'the completed first download yielded a review token before its Existing Assets choice');
  } finally {
    console.log = priorLog;
    resumePreparation();
    delete globalThis.__crateTestReviewLocatorWait;
    if (reviewPromise) review = await reviewPromise;
    if (review?.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }
  const decided = await waitForProject(project.id, p => p.assetBaseline?.status === 'decision-required',
    'the completed snapshot presents the choice');
  assert.equal(decided.figmaFirstImportPendingAt, undefined);
  assert.equal(decided.figmaFirstImportEffectsPendingAt, undefined);
  assert.equal((await callIpcRaw('projects:prepare-package-review', project.id)).error,
    'asset_baseline_decision_required');
});

test('PR-4 structural round (Astra r4 H2): an in-flight CDN batch cannot write a superseded file after a mixed poll resumes', async () => {
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic two-file project');
  const stored = fakeStoreInstance.data.projects.find(item => item.id === project.id);
  stored.figmaTrackedFiles = ['FIG22', 'FIG33'].map(key => ({ key, requestedPageId: '1:1' }));
  delete stored.figmaSession;
  const scope = (key, decision) => ({
    ...LANE_SCOPE_ENTRY, fileKey: key, primaryKey: key, readDecision: decision,
  });
  // PR #385 (run 348): this regression is about a LATER import's job racing
  // a newer package scan (first imports are staged and released whole).  The
  // project's first import is an empty, complete read of both files.
  nextFigmaScanResult = figmaScanResult([], [scope('FIG22', 'read'), scope('FIG33', 'read')]);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true);
  const staleAsset = laneAsset('older-only');
  nextFigmaScanResult = figmaScanResult([staleAsset], [
    scope('FIG22', 'read'),
    { ...scope('FIG33', 'refused-cooldown'), fileFetchStatus: 'failed', assetFetchStatus: 'not-attempted' },
  ]);
  let started = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  setDistinctDecisionFigmaDownloadResponse();
  const serve = fetchHandler;
  fetchHandler = async (...args) => {
    if (new URL(args[0]).pathname.endsWith('/older-only.png')) {
      started = true;
      await gate;
    }
    return serve(...args);
  };
  const poll = callIpc('figma:scan-project', project.id);
  try {
    await waitForCondition(() => started, 'the older download is still on the wire', 3000);
    const tracked = (await projectById(project.id)).figmaSession.trackedFiles.map(file => file.key);
    assert.deepEqual(tracked.sort(), ['FIG22', 'FIG33']);
    // The newer scan succeeds on the same page, where the old image is gone.
    nextFigmaScanResult = figmaScanResult([], [scope('FIG22', 'read'), scope('FIG33', 'read')]);
    const newer = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(newer.error, undefined, 'the newer package scan completed');
    assert.equal(figmaAutoCount(await projectById(project.id)), 0);
    release();
    assert.equal((await poll).success, true);
    const final = await projectById(project.id);
    assert.equal(final.files.some(f => f.figmaAssetIdentity === staleAsset.imageRef), false,
      'the late response inserted the asset that the newer scan had superseded');
  } finally {
    release();
    await poll;
  }
});

test('PR-4 structural round (Astra r4 Medium): a versionless delayed poll preserves the newer package read failure', async () => {
  const project = await createConnectedFigmaProject('Synthetic page revision');
  const poller = await waitForFigmaPollTimer();
  const state = { version: '7', images: ['img-a'] };
  const requests = [];
  useRealFigmaAutoTrackScan = true;
  const baseFetch = lowSeatFigmaFetch(requests, state);
  fetchHandler = baseFetch;
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  await waitForProject(project.id, p => figmaAutoCount(p) === 1 &&
    Number.isSafeInteger(p.figmaAssetBaselineEstablishedAt), 'version 7 was imported');
  let captured = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  fetchHandler = async (rawUrl, options) => {
    const endpoint = figmaTestEndpoint(new URL(rawUrl));
    if (!captured && endpoint === '/v1/files/FIG22/meta') {
      // Successful metadata with no version or timestamp.
      const response = figmaApiResponse(200, { file: { name: 'Synthetic document' } });
      captured = true;
      await gate;
      return response;
    }
    if (state.version === '8' && endpoint === '/v1/files/FIG22') {
      requests.push(endpoint);
      return figmaApiResponse(404, {});
    }
    return baseFetch(rawUrl, options);
  };
  try {
    poller.fn(...poller.args);
    await waitForCondition(() => captured, 'the timer has metadata without a version or timestamp', 3000);
    state.version = '8';
    const scan = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(typeof scan.error, 'string', 'the newer package read failed closed');
    const latest = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.equal(latest.lockStatus, 'unresolved', 'the package read cleared the lock');
    const documentReads = requests.filter(p => p === '/v1/files/FIG22').length;
    rendererMessages.length = 0;
    release();
    await waitForRendererMessage('figma:scan-complete', m => m.data?.projectId === project.id, 5000);
    assert.equal(requests.filter(p => p === '/v1/files/FIG22').length, documentReads,
      'the delayed timer used the stored result');
    const final = (await projectById(project.id)).figmaSession.trackedFiles[0];
    assert.equal(final.lockStatus, latest.lockStatus, 'the newer unresolved lock must survive');
    assert.equal(final.lockedPageId, null);
    assert.equal(final.fileFetchStatus, latest.fileFetchStatus, 'the newer read status stands');
    assert.notEqual(final.fileFetchStatus, 'success');
    assert.equal(final.fileFetchFailureReason, latest.fileFetchFailureReason, 'the newer failure reason stands');
    assert.equal(final.warning, latest.warning, 'the newer warning stands');
  } finally {
    release();
  }
});

// ---------- PR-4 follow-up round (pr4/FIX-ROUND-6.md, Astra r5) ----------
// Regressions from Astra's round-5 probes (pr4/review/r5/astra/).  The
// unlink probe (High 2) waits on Bryant's decision and is not here.

// PR #385 (run 348): a staged first import publishes whole or not at all, so
// it never leaves an interrupted import behind.  These regressions now seed
// the state a c5d9eab-family build left (route A's legacy record): the rows
// of an incomplete import, plus figmaFirstImportPendingAt and
// figmaUnfinishedImportFileKeys written into the store.  Their assertions
// are unchanged.
async function seedInterruptedLegacyFirstImport(scopeMode, name, kept = 12) {
  storedFigmaToken = null;
  const url = 'https://www.figma.com/file/FIG22/Synthetic?page-id=1%3A1';
  const project = await callIpc('projects:create', name, 'branding', scopeMode, url);
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  storedFigmaToken = 'test-token';
  nextFigmaScanResult = existingDecisionSnapshot(kept);
  const incompleteEntry = scopeMode === 'entire-file'
    ? { ...LANE_SCOPE_ENTRY, scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null, assetFetchStatus: 'failed', assetFetchFailureReason: 'incomplete' }
    : { ...LANE_SCOPE_ENTRY, assetFetchStatus: 'failed', assetFetchFailureReason: 'incomplete' };
  nextFigmaScanResult.scopeEntries = [incompleteEntry];
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  const stored = fakeStoreInstance.data.projects.find(item => item.id === project.id);
  stored.figmaFirstImportPendingAt = Date.now();
  stored.figmaUnfinishedImportFileKeys = ['FIG22'];
  await callIpc('projects:pause', project.id);
  nextFigmaScanResult = existingDecisionSnapshot(26);
  nextFigmaScanResult.scopeEntries = [scopeMode === 'entire-file'
    ? { ...LANE_SCOPE_ENTRY, scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null }
    : { ...LANE_SCOPE_ENTRY }];
  const partial = await projectById(project.id);
  assert.equal(figmaAutoCount(partial), kept, 'the interrupted import\'s rows');
  assert.equal(Number.isSafeInteger(partial.figmaAssetBaselineEstablishedAt), false);
  return { project, partial, url };
}

async function interruptEntireFileFirstImport(recover, assertion) {
  const { project, partial } = await seedInterruptedLegacyFirstImport('entire-file', 'Synthetic interrupted Entire File');
  assert.ok(Number.isSafeInteger(partial.figmaFirstImportPendingAt));
  let review;
  try {
    await recover(project.id);
    const after = await projectById(project.id);
    assert.equal(after.figmaScopeMode, 'entire-file');
    assert.equal(after.assetBaseline?.decision ?? null, null);
    assert.ok(Number.isSafeInteger(after.figmaFirstImportPendingAt), 'the interrupted rows are still provisional');
    review = await callIpcRaw('projects:prepare-package-review', project.id);
    const partialNames = new Set(partial.files.filter(f => f.source === 'figma-auto').map(f => f.name));
    assert.equal(typeof review?.token === 'string' && (review.files || []).some(f => partialNames.has(f.name)),
      false, assertion);
  } finally {
    if (review?.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }
}

test('fix 6 (Astra r5 High 3): a resume that receives only a 429 keeps the interrupted import out of Package Review', async () => {
  await interruptEntireFileFirstImport(async id => {
    nextFigmaScanResult = figmaRateLimitedScanResult(60_000);
    await callIpc('projects:start-watching', id);
    await callIpc('figma:scan-project', id);
    const resumed = await waitForProjectWithin(id, p => p.figmaSession?.rateLimitRetryAt > Date.now(),
      'the resumed scan received its 429', 5000);
    assert.ok(resumed.figmaTrackedFiles.length > 0);
    assert.equal(Number.isSafeInteger(resumed.figmaAssetBaselineEstablishedAt), false);
  }, 'a retry that read no assets must not release the interrupted import');
});

test('fix 6 (Astra r5 High 1): a late render never replaces the bytes of a newer authoritative package scan', async () => {
  // Seed the synthetic connection when running this case in isolation.
  if (!testFigmaIdentity) await cleanupProjectsAndTimers();
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic render ordering');
  const render = { ...laneAsset('stable-render'), nodeId: '2:1' };
  delete render.imageRef;
  const oldUrl = 'https://cdn.figma.example/older-render.png';
  const newUrl = 'https://cdn.figma.example/newer-render.png';
  const entry = { ...LANE_SCOPE_ENTRY, readDecision: 'read' };
  // PR #385 (run 348): about a LATER import racing a newer package scan; the
  // first import is an empty, complete read (first imports are staged whole).
  nextFigmaScanResult = figmaScanResult([], [entry]);
  assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
  assert.equal(Number.isSafeInteger((await projectById(project.id)).figmaAssetBaselineEstablishedAt), true);
  nextFigmaScanResult = figmaScanResult([{ ...render, url: oldUrl }], [entry]);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let started = false;
  fetchHandler = async rawUrl => {
    assert.equal(String(rawUrl), oldUrl);
    started = true;
    await hold;
    return { ok: true, status: 200, buffer: async () => Buffer.from('old'), json: async () => ({}) };
  };
  const poll = callIpc('figma:scan-project', project.id);
  try {
    await waitForCondition(() => started, 'the older render request is in flight', 3000);
    // The newer scan must actually prove the node belongs to the locked
    // page at the revision it renders, even with an older download in flight.
    useRealFigmaAutoTrackScan = true;
    const requests = [];
    fetchHandler = metaAndDocument(requests, {
      '/v1/files/FIG22': () => figmaApiResponse(200, {
        version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [
          { id: '1:1', type: 'CANVAS', name: 'Page One', children: [
            { id: render.nodeId, type: 'VECTOR', name: 'Logo', exportSettings: [{ format: 'PNG' }] },
          ] },
        ] },
      }),
      '/v1/images/FIG22?ids=2:1&format=png&scale=2&version=7': () => figmaApiResponse(200, { images: { [render.nodeId]: newUrl } }),
      '/newer-render.png': () => ({ ok: true, status: 200, buffer: async () => Buffer.from('newer render') }),
    });
    const newer = await callIpc('projects:pre-package-scan', project.id);
    assert.equal(newer.error, undefined);
    assert.equal(requests.filter(url => url === '/newer-render.png').length, 1);
    const current = await projectById(project.id);
    const row = current.files.find(f => f.figmaAssetIdentity === render.nodeId);
    assert.ok(row, 'the newer scan persisted the render');
    assert.equal(fs.readFileSync(row.path, 'utf8'), 'newer render');
    release();
    await poll;
    assert.equal(fs.readFileSync(row.path, 'utf8'), 'newer render',
      'a late download cannot replace the bytes beneath the newer row');
  } finally {
    release();
    await poll;
  }
});

test('fix 6 (Astra r5 High 4): a first package scan that fails after a written batch cannot authorize that batch', async () => {
  storedFigmaToken = null;
  const project = await createLinkedFigmaProject('Synthetic interrupted package scan');
  nextFigmaScanResult = existingDecisionSnapshot(25);
  nextFigmaScanResult.scopeEntries = [{ ...LANE_SCOPE_ENTRY, readDecision: 'read', assetFetchStatus: 'failed', assetFetchFailureReason: 'incomplete' }];
  let scan = await callIpc('projects:pre-package-scan', project.id);
  while (scan && scan.figmaImport && ['started', 'running'].includes(scan.figmaImport.outcome)) {
    scan = await callIpc('projects:pre-package-scan', project.id);
  }
  assert.match(scan.error, /could not securely retrieve all Figma assets/i);
  const failed = await projectById(project.id);
  assert.equal(figmaAutoCount(failed), 25, 'the successful rows were released together');
  assert.ok(Number.isSafeInteger(failed.figmaAssetBaselinePendingAt), 'the import is incomplete: baseline pending');
  assert.equal(failed.figmaFirstImportPendingAt, undefined, 'no provisional record is written');
  assert.equal(failed.assetBaseline?.decision ?? null, null);
  assert.equal(Number.isSafeInteger(failed.figmaAssetBaselineEstablishedAt), false);
  let review;
  try {
    review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review?.token, 'undefined', 'a failed first package import cannot authorize its rows');
    assert.match(String(review?.error), /could not securely retrieve all Figma assets/i, 'the scan\'s own message');
  } finally {
    if (review?.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }
});

// ---------- PR-4 follow-up round, unlink (Bryant, route A) ----------
// An unlinked file's unfinished first-import rows are kept, left out of
// Package Review, its counts and the package (with a notice), and only the
// same file, linked again, finishes them.

const unfinishedUnlinkedNotice = count => (count === 1
  ? '1 Figma asset didn’t finish importing and won’t be packaged. It’s still in your project. Reconnect the same Figma file to finish.'
  : `${count} Figma assets didn’t finish importing and won’t be packaged. They’re still in your project. Reconnect the same Figma file to finish.`);

async function interruptFirstImportThenUnlink(scopeMode, name) {
  const { project, url } = await seedInterruptedLegacyFirstImport(scopeMode, name);
  const unlink = await callIpc('projects:set-figma-link', project.id, { action: 'remove' });
  assert.equal(unlink.success, true);
  const unlinked = await projectById(project.id);
  assert.deepEqual(unlinked.figmaTrackedFiles, []);
  const unfinished = unlinked.files.filter(file => file.source === 'figma-auto');
  assert.ok(unfinished.length > 0 && unfinished.length < 26);
  assert.deepEqual(unlinked.figmaUnfinishedImportFileKeys, ['FIG22'], 'the unfinished import is recorded for its file');
  return { project, unfinished, url };
}

test('fix 6 (route A, Entire File): after unlink the rest packages, the unfinished rows are left out of review, counts, output and manifest, and the notice says so', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-unfinished-unlinked-'));
  const diagnosticsBefore = (fakeStoreInstance.get('settings') || {}).includeDiagnosticReport === true;
  try {
    const name = 'Synthetic unlinked Entire File';
    const { project, unfinished } = await interruptFirstImportThenUnlink('entire-file', name);
    const otherPath = path.join(tmpRoot, 'other-asset.png');
    fs.writeFileSync(otherPath, 'other asset');
    await addFigmaAutoFileToProject(project.id, otherPath, { figmaFileKey: 'OTHER9', assetOrigin: 'added', figmaScopeMode: 'entire-file' });
    const notice = unfinishedUnlinkedNotice(unfinished.length);
    const unfinishedNames = new Set(unfinished.map(file => file.name));

    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    try {
      assert.equal(typeof review.token, 'string', 'the project is not wholly blocked');
      assert.equal(review.materializable, true);
      assert.equal(review.message, notice, 'the notice, with the count');
      assert.equal(review.files.some(file => unfinishedNames.has(file.name)), false, 'no unfinished row in the review');
      assert.equal(review.files.length, 1, 'the other row is reviewed');
      assert.equal(review.totalFiles, 1, 'the subtotal leaves them out');
    } finally {
      if (review.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
    }

    await callIpc('settings:update', 'includeDiagnosticReport', true);
    const outputDir = path.join(tmpRoot, 'out');
    const result = await callIpc('projects:package', project.id, outputDir);
    assert.equal(result.success, true);
    assert.equal(result.copiedCount, 1);
    assert.equal(result.totalFiles, 1);
    assert.deepEqual(result.errors, [notice], 'Package Details says what was left out');
    const folder = packageFolder(outputDir, name);
    const written = [];
    const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else written.push(entry.name); } };
    walk(folder);
    assert.ok(written.includes('other-asset.png'));
    assert.equal(written.some(file => unfinishedNames.has(file)), false, 'no unfinished row in the output');
    const manifestText = JSON.stringify(readManifest(outputDir, name));
    for (const file of unfinished) assert.equal(manifestText.includes(file.name), false, 'nor in the manifest');
    const after = await projectById(project.id);
    assert.equal(after.files.filter(file => unfinishedNames.has(file.name)).length, unfinished.length, 'nothing was deleted');
  } finally {
    await callIpc('settings:update', 'includeDiagnosticReport', diagnosticsBefore);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('fix 6 (route A, Current Page): after unlink the unfinished rows are left out of review with the notice', async () => {
  const { project, unfinished } = await interruptFirstImportThenUnlink('current-page', 'Synthetic unlinked Current Page');
  const unfinishedNames = new Set(unfinished.map(file => file.name));
  const review = await callIpcRaw('projects:prepare-package-review', project.id);
  try {
    assert.notEqual(review.error, 'figma_still_reading', 'the project is not held');
    assert.ok(String(review.message).includes(unfinishedUnlinkedNotice(unfinished.length)), 'the notice, with the count');
    assert.equal((review.files || []).some(file => unfinishedNames.has(file.name)), false);
  } finally {
    if (review.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }
  assert.equal(figmaAutoCount(await projectById(project.id)), unfinished.length, 'nothing was deleted');
});

test('fix 6 (route A, Astra r5 High 2): relinking the same file finishes the import, then the Existing Assets choice follows', async () => {
  const { project, url } = await interruptFirstImportThenUnlink('entire-file', 'Synthetic relinked same file');
  const relink = await callIpc('projects:set-figma-link', project.id, { url, scopeMode: 'entire-file' });
  assert.equal(relink.success, true);
  const held = await callIpcRaw('projects:prepare-package-review', project.id);
  assert.equal(typeof held?.token, 'undefined', 'linked again, the unfinished rows hold the review until their import finishes');
  await callIpc('projects:start-watching', project.id);
  await callIpc('figma:scan-project', project.id);
  const finished = await waitForProjectWithin(project.id, p => p.assetBaseline?.status === 'decision-required',
    'the relinked import finishes and asks for the Existing Assets choice', 5000);
  assert.equal(figmaAutoCount(finished), 26);
  assert.equal(finished.figmaUnfinishedImportFileKeys, undefined, 'finished');
  assert.equal(finished.figmaFirstImportPendingAt, undefined);
  assert.equal((await callIpcRaw('projects:prepare-package-review', project.id)).error, 'asset_baseline_decision_required');
});

test('fix 6 (route A): linking a different file never finishes or releases the old file\'s unfinished rows', async () => {
  const { project, unfinished } = await interruptFirstImportThenUnlink('entire-file', 'Synthetic relinked other file');
  setFigmaDownloadResponse('other file asset');
  const relink = await callIpc('projects:set-figma-link', project.id, {
    url: 'https://www.figma.com/file/FIG99/Other?page-id=1%3A1', scopeMode: 'entire-file',
  });
  assert.equal(relink.success, true);
  nextFigmaScanResult = figmaScanResult([{
    url: 'https://cdn.figma.example/other-0.png', imageRef: 'other-0', name: 'Other 0', format: 'png',
    figmaFileKey: 'FIG99', figmaFileName: 'Other', figmaPageId: '1:1', figmaPageName: 'Page One',
  }], [{ ...LANE_SCOPE_ENTRY, fileKey: 'FIG99', primaryKey: 'FIG99', scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null }]);
  await callIpc('projects:start-watching', project.id);
  await callIpc('figma:scan-project', project.id);
  const scanned = await waitForProjectWithin(project.id, p => p.files.some(file => file.figmaFileKey === 'FIG99') &&
    p.figmaFirstImportPendingAt === undefined, 'the new file\'s import finished', 5000);
  assert.deepEqual(scanned.figmaUnfinishedImportFileKeys, ['FIG22'], 'the old file is still unfinished');
  if (scanned.assetBaseline?.status === 'decision-required') {
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);
  }
  assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);
  const unfinishedNames = new Set(unfinished.map(file => file.name));
  const review = await callIpcRaw('projects:prepare-package-review', project.id);
  try {
    assert.equal(typeof review.token, 'string');
    assert.equal(review.message, unfinishedUnlinkedNotice(unfinished.length), 'still left out, still said');
    assert.equal(review.files.some(file => unfinishedNames.has(file.name)), false);
    assert.ok(review.files.some(file => file.name.includes('Other')), 'the new file\'s asset is reviewed');
  } finally {
    if (review.token) await callIpcRaw('projects:package-review-closed', project.id, review.token);
  }
});

test('fix 6 (Astra r5 High 2 probe): an unlinked Entire File project cannot review rows of an interrupted first import', async () => {
  await interruptEntireFileFirstImport(async id => {
    const unlink = await callIpc('projects:set-figma-link', id, { action: 'remove' });
    assert.equal(unlink.success, true);
    assert.deepEqual((await projectById(id)).figmaTrackedFiles, []);
  }, 'unlinking must not authorize the unfinished Figma files');
});

test('PR 2A: figma:scan-project shares figmaManualScanInFlight with figma:scan-now and emits figma:scan-started', async () => {
  const project = await createLinkedFigmaProject('PR 2A Manual Scan Guard');
  nextFigmaScanResult = figmaScanResult([], [{
    ...LANE_SCOPE_ENTRY,
    fileKey: 'FIG22',
    primaryKey: 'FIG22',
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
  }]);
  const initial = await callIpc('figma:scan-project', project.id);
  assert.equal(initial.success, true);

  const startedBefore = rendererMessages.filter(
    message => message.channel === 'figma:scan-started' && message.data?.projectId === project.id
  ).length;
  const invocationsBefore = figmaScanInvocationCount;
  figmaScanDelayMs = 80;
  try {
    const firstScan = callIpc('figma:scan-project', project.id);
    await waitForCondition(
      () => figmaScanInvocationCount > invocationsBefore,
      'first figma:scan-project should start scanning'
    );

    const duplicateProjectScan = await callIpc('figma:scan-project', project.id);
    assert.deepEqual(duplicateProjectScan, { success: true, inFlight: true, skipped: true });

    const overlappingScanNow = await callIpc('figma:scan-now');
    assert.equal(overlappingScanNow.triggered, 0);
    assert.equal(overlappingScanNow.inFlight, true);
    assert.equal(figmaScanInvocationCount, invocationsBefore + 1, 'duplicate triggers must not launch a second scan');

    const startedDuring = rendererMessages.filter(
      message => message.channel === 'figma:scan-started' && message.data?.projectId === project.id
    ).length;
    assert.equal(startedDuring, startedBefore + 1, 'figma:scan-started emitted once for the active scan');

    const firstResult = await firstScan;
    assert.equal(firstResult.success, true);
  } finally {
    figmaScanDelayMs = 0;
  }

  // Once settled, figmaManualScanInFlight is released and a new manual scan runs normally.
  const followUp = await callIpc('figma:scan-project', project.id);
  assert.equal(followUp.success, true);
  assert.equal(followUp.inFlight, undefined);
  assert.equal(figmaScanInvocationCount, invocationsBefore + 2);
});

test('Phase 2B: clean Figma layer names and byte-sniffed real extensions (JPEG, PNG, WebP, SVG, GIF Content-Type fallback)', async () => {
  const project = await createLinkedFigmaProject('Phase 2B Clean Names Formats');
  establishEmptyFigmaBaseline(project.id);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const webpBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
  const svgBytes = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  const gifFallbackBytes = Buffer.from('opaque-gif-stream-placeholder', 'utf8');

  const payloadByUrl = new Map([
    ['https://cdn.figma.example/opaque-1', { bytes: jpegBytes, contentType: 'application/octet-stream' }],
    ['https://cdn.figma.example/opaque-2', { bytes: pngBytes, contentType: 'application/octet-stream' }],
    ['https://cdn.figma.example/opaque-3', { bytes: webpBytes, contentType: 'application/octet-stream' }],
    ['https://cdn.figma.example/opaque-4', { bytes: svgBytes, contentType: 'text/plain' }],
    ['https://cdn.figma.example/opaque-5', { bytes: gifFallbackBytes, contentType: 'image/gif; charset=binary' }],
  ]);

  const previousFetchHandler = fetchHandler;
  fetchHandler = async (url) => {
    const entry = payloadByUrl.get(String(url).split('?')[0]);
    if (!entry) return { ok: false, status: 404, buffer: async () => Buffer.alloc(0), headers: { get: () => null } };
    return {
      ok: true,
      status: 200,
      buffer: async () => entry.bytes,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? entry.contentType : null) },
    };
  };
  try {
    nextFigmaScanResult = figmaScanResult([
      {
        url: 'https://cdn.figma.example/opaque-1',
        nodeId: 'img-b2-1',
        imageRef: 'img-b2-1',
        name: 'abcdef0123456789__Hero Banner.png',
        figmaLayerName: 'Hero Banner.png',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/opaque-2',
        nodeId: 'img-b2-2',
        imageRef: 'img-b2-2',
        name: '0123456789abcdef__Icons / Logo:2x',
        figmaLayerName: 'Icons / Logo:2x',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/opaque-3',
        nodeId: 'img-b2-3',
        imageRef: 'img-b2-3',
        name: 'Card.v2',
        figmaLayerName: 'Card.v2',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/opaque-4',
        nodeId: 'img-b2-4',
        imageRef: 'img-b2-4',
        name: 'Vector Mark',
        figmaLayerName: 'Vector Mark',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/opaque-5',
        nodeId: 'img-b2-5',
        imageRef: 'img-b2-5',
        name: 'Spinner',
        figmaLayerName: 'Spinner',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
    ], [LANE_SCOPE_ENTRY]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    const fresh = await waitForProject(project.id, item => item.files.length === 5, 'All 5 Phase 2B assets imported');
    const byId = new Map(fresh.files.map(file => [file.figmaAssetIdentity, file]));
    assert.equal(byId.get('img-b2-1').name, 'Hero Banner.jpg');
    assert.equal(byId.get('img-b2-1').ext, '.jpg');
    assert.equal(byId.get('img-b2-1').figmaLayerName, 'Hero Banner');
    assert.equal(byId.get('img-b2-1').figmaDetectedFormat, 'jpg');

    assert.equal(byId.get('img-b2-2').name, 'Icons Logo-2x.png');
    assert.equal(byId.get('img-b2-2').ext, '.png');

    assert.equal(byId.get('img-b2-3').name, 'Card.v2.webp');
    assert.equal(byId.get('img-b2-3').ext, '.webp');

    assert.equal(byId.get('img-b2-4').name, 'Vector Mark.svg');
    assert.equal(byId.get('img-b2-4').ext, '.svg');

    assert.equal(byId.get('img-b2-5').name, 'Spinner.gif');
    assert.equal(byId.get('img-b2-5').ext, '.gif');
  } finally {
    fetchHandler = previousFetchHandler;
  }
});

test('Phase 2B scenario: legacy cached JPEG and selection survive refresh; adding duplicate same-label images exports byte-based extensions without overwrites, needless fetches, or drift', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-phase2b-scenario-'));
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2B Legacy JPEG Scenario');
    const cacheDir = projectCacheDir('figma-assets', project.id);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

    const legacyJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x11, 0x22]);
    const secondJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x33, 0x44]);
    const thirdPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x55, 0x66]);

    const legacyAsset = {
      url: 'https://cdn.figma.example/hero-legacy',
      nodeId: 'img-hero-legacy',
      imageRef: 'img-hero-legacy',
      name: '0123456789abcdef__Hero',
      figmaLayerName: 'Hero',
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    };

    // Establish a genuine initial baseline + Existing Assets decision, then rewrite
    // the stored row and cache file to a pre-2B legacy cached JPEG mislabeled .png.
    fetchHandler = async () => ({
      ok: true,
      status: 200,
      buffer: async () => legacyJpegBytes,
      headers: { get: () => null },
    });
    nextFigmaScanResult = figmaScanResult([legacyAsset], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);

    const legacyPath = path.join(cacheDir, 'Brand_Cloud_0123456789abcdef__Hero.png');
    fs.writeFileSync(legacyPath, legacyJpegBytes, { mode: 0o600 });
    const allProjects = fakeStoreInstance.get('projects');
    const targetProject = allProjects.find(item => item.id === project.id);
    const initialCachePath = targetProject.files[0].path;
    if (initialCachePath && initialCachePath !== legacyPath && fs.existsSync(initialCachePath)) fs.unlinkSync(initialCachePath);
    delete targetProject.files[0].fileId;
    delete targetProject.files[0].figmaBytesDeferred;
    targetProject.files[0].path = legacyPath;
    targetProject.files[0].name = 'Brand_Cloud_0123456789abcdef__Hero.png';
    targetProject.files[0].ext = '.png';
    delete targetProject.files[0].figmaLayerName;
    delete targetProject.files[0].figmaDetectedFormat;
    fakeStoreInstance.set('projects', allProjects);

    // User excludes the legacy row before refreshing (via real user toggle entry point).
    await callIpc('projects:remove-file', project.id, legacyPath);
    let workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.equal(workspace.files.find(file => file.name === 'Brand_Cloud_0123456789abcdef__Hero.png')?.excluded, true);

    const fetchedUrls = [];
    fetchHandler = async (url) => {
      const bare = String(url).split('?')[0];
      fetchedUrls.push(bare);
      if (bare === 'https://cdn.figma.example/hero-second') {
        return { ok: true, status: 200, buffer: async () => secondJpegBytes, headers: { get: () => null } };
      }
      if (bare === 'https://cdn.figma.example/hero-third') {
        return { ok: true, status: 200, buffer: async () => thirdPngBytes, headers: { get: () => null } };
      }
      throw new Error(`Unexpected CDN fetch for ${bare}`);
    };

    // Refresh 1: only legacy JPEG exists -> zero CDN fetch, locally sniffed to Hero.jpg, Exclude preserved.
    nextFigmaScanResult = figmaScanResult([legacyAsset], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'legacy cached JPEG must not be re-fetched');
    let fresh = await projectById(project.id);
    assert.equal(fresh.files.length, 1);
    assert.equal(fresh.files[0].path, legacyPath, 'legacy cache file path stays valid on disk');
    assert.equal(fresh.files[0].name, 'Hero.jpg');
    assert.equal(fresh.files[0].ext, '.jpg');
    assert.equal(fresh.files[0].figmaLayerName, 'Hero');
    assert.equal(fresh.files[0].figmaDetectedFormat, 'jpg');
    workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.equal(workspace.files[0].name, 'Hero.jpg');
    assert.equal(workspace.files[0].excluded, true, 'existing Exclude selection survives legacy upgrade and refresh');

    // User toggles legacy Hero.jpg back to Included before adding duplicate-name assets.
    await callIpc('projects:remove-file', project.id, legacyPath);
    workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.equal(workspace.files[0].excluded, false);

    // Refresh 2: add a second same-label JPEG and a third same-label PNG.
    const secondAsset = {
      url: 'https://cdn.figma.example/hero-second',
      nodeId: 'img-hero-second',
      imageRef: 'img-hero-second',
      name: 'Hero',
      figmaLayerName: 'Hero',
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    };
    const thirdAsset = {
      url: 'https://cdn.figma.example/hero-third',
      nodeId: 'img-hero-third',
      imageRef: 'img-hero-third',
      name: 'Hero',
      figmaLayerName: 'Hero',
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    };
    nextFigmaScanResult = figmaScanResult([legacyAsset, secondAsset, thirdAsset], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(
      fetchedUrls.slice().sort(),
      ['https://cdn.figma.example/hero-second', 'https://cdn.figma.example/hero-third'],
      'only the two new images are fetched; legacy JPEG is reused without network'
    );

    fresh = await projectById(project.id);
    assert.equal(fresh.files.length, 3);
    assert.equal(new Set(fresh.files.map(file => file.path)).size, 3, 'all three cache paths are distinct');

    // Review Assets keeps clean readable same-label names without list-level collision suffixing.
    workspace = await callIpc('projects:get-asset-workspace', project.id);
    assert.deepEqual(
      workspace.files.map(file => file.name).sort(),
      ['Hero.jpg', 'Hero.jpg', 'Hero.png']
    );

    // Refresh 3 (unchanged, while still watching): zero new fetches, zero name/path/selection drift.
    const fetchesBeforeUnchanged = fetchedUrls.length;
    const snapshotBefore = fresh.files.map(file => ({
      path: file.path,
      name: file.name,
      ext: file.ext,
      figmaLayerName: file.figmaLayerName,
      figmaDetectedFormat: file.figmaDetectedFormat,
    }));
    nextFigmaScanResult = figmaScanResult([legacyAsset, secondAsset, thirdAsset], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(fetchedUrls.length, fetchesBeforeUnchanged, 'unchanged refresh performs zero fetches');
    const afterUnchanged = await projectById(project.id);
    assert.deepEqual(
      afterUnchanged.files.map(file => ({
        path: file.path,
        name: file.name,
        ext: file.ext,
        figmaLayerName: file.figmaLayerName,
        figmaDetectedFormat: file.figmaDetectedFormat,
      })),
      snapshotBefore,
      'unchanged refresh causes zero metadata or path drift'
    );

    // Package in by-extension-v1 layout -> real byte-based extensions, deterministic suffixing, zero overwrites.
    const outByExt = path.join(tmpRoot, 'out-by-ext');
    const pkgByExt = await callIpc('projects:package', project.id, outByExt);
    assert.equal(pkgByExt.success, true, JSON.stringify(pkgByExt));
    assert.equal(pkgByExt.copiedCount, 3);
    const byExtFolder = packageFolder(outByExt, 'Phase 2B Legacy JPEG Scenario');
    const jpgDirFiles = fs.readdirSync(path.join(byExtFolder, 'JPG')).sort();
    const pngDirFiles = fs.readdirSync(path.join(byExtFolder, 'PNG')).sort();
    assert.deepEqual(jpgDirFiles, ['Hero.jpg', 'Hero_1.jpg']);
    assert.deepEqual(pngDirFiles, ['Hero.png']);
    const packagedJpegBuffers = jpgDirFiles.map(name => fs.readFileSync(path.join(byExtFolder, 'JPG', name)));
    assert.equal(packagedJpegBuffers.some(buf => buf.equals(legacyJpegBytes)), true, 'legacy JPEG bytes exported cleanly');
    assert.equal(packagedJpegBuffers.some(buf => buf.equals(secondJpegBytes)), true, 'second JPEG bytes exported without overwrite');
    assert.equal(fs.readFileSync(path.join(byExtFolder, 'PNG', 'Hero.png')).equals(thirdPngBytes), true, 'PNG bytes exported cleanly');

    // Also verify flat layout exports clean byte-based extensions with deterministic collision suffix.
    const prevLayout = ((await callIpc('settings:get')) || {}).packageOutputLayoutMode;
    await callIpc('settings:update', 'packageOutputLayoutMode', 'flat');
    try {
      const outFlat = path.join(tmpRoot, 'out-flat');
      const pkgFlat = await callIpc('projects:package', project.id, outFlat);
      assert.equal(pkgFlat.success, true, JSON.stringify(pkgFlat));
      assert.equal(pkgFlat.copiedCount, 3);
      const flatFolder = packageFolder(outFlat, 'Phase 2B Legacy JPEG Scenario');
      assert.deepEqual(fs.readdirSync(flatFolder).sort(), ['Hero.jpg', 'Hero.png', 'Hero_1.jpg']);
    } finally {
      await callIpc('settings:update', 'packageOutputLayoutMode', prevLayout || 'by-extension-v1');
    }
  } finally {
    fetchHandler = previousFetchHandler;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2B cache reuse: row-less pre-2B legacy cache files (including mislabeled .png JPEG and .jpeg) are reused without CDN fetch or duplicate files', async () => {
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2B Rowless Legacy Cache Reuse');
    const cacheDir = projectCacheDir('figma-assets', project.id);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

    const heroJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xaa, 0xbb]);
    const bannerJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xcc, 0xdd]);
    const legacyHeroPath = path.join(cacheDir, 'Brand_Cloud_0123456789abcdef__Hero.png');
    const legacyBannerPath = path.join(cacheDir, 'Brand_Cloud_fedcba9876543210__Banner.jpeg');
    fs.writeFileSync(legacyHeroPath, heroJpegBytes, { mode: 0o600 });
    fs.writeFileSync(legacyBannerPath, bannerJpegBytes, { mode: 0o600 });

    const cacheBefore = fs.readdirSync(cacheDir).sort();
    const fetchedUrls = [];
    fetchHandler = async (url) => {
      fetchedUrls.push(String(url));
      throw new Error(`Expected zero CDN fetches when reusing legacy cache, got ${url}`);
    };

    nextFigmaScanResult = figmaScanResult([
      {
        url: 'https://cdn.figma.example/rowless-hero',
        nodeId: 'img-rowless-hero',
        imageRef: 'img-rowless-hero',
        name: '0123456789abcdef__Hero',
        figmaLayerName: 'Hero',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/rowless-banner',
        nodeId: 'img-rowless-banner',
        imageRef: 'img-rowless-banner',
        name: 'fedcba9876543210__Banner',
        figmaLayerName: 'Banner',
        format: 'jpeg',
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
    ], [LANE_SCOPE_ENTRY]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'row-less legacy cache files must be reused with zero CDN fetches');

    const fresh = await waitForProject(project.id, item => item.files.length === 2, 'Both row-less legacy cache files attached');
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), cacheBefore, 'no duplicate cache files should be created');
    const byId = new Map(fresh.files.map(file => [file.figmaAssetIdentity, file]));
    assert.equal(byId.get('img-rowless-hero').path, legacyHeroPath);
    assert.equal(byId.get('img-rowless-hero').name, 'Hero.jpg');
    assert.equal(byId.get('img-rowless-hero').ext, '.jpg');
    assert.equal(byId.get('img-rowless-hero').figmaLayerName, 'Hero');
    assert.equal(byId.get('img-rowless-hero').figmaDetectedFormat, 'jpg');

    assert.equal(byId.get('img-rowless-banner').path, legacyBannerPath);
    assert.equal(byId.get('img-rowless-banner').name, 'Banner.jpg');
    assert.equal(byId.get('img-rowless-banner').ext, '.jpg');
    assert.equal(byId.get('img-rowless-banner').figmaLayerName, 'Banner');
    assert.equal(byId.get('img-rowless-banner').figmaDetectedFormat, 'jpg');
  } finally {
    fetchHandler = previousFetchHandler;
  }
});

// ---------- Phase 2C: Deferred existing Figma image bytes + Package-only hydration ----------

test('Phase 2C: deferred first inventory does zero CDN fetches, survives unrelated mutations/refresh without stamping .png, persists zero signed URLs, and Skip Existing packages with zero downloads', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-phase2c-skip-'));
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Deferred Skip');
    const fetchedUrls = [];
    fetchHandler = async (url) => {
      fetchedUrls.push(String(url));
      throw new Error(`Unexpected CDN fetch during deferred first inventory or Skip Existing: ${url}`);
    };
    nextFigmaScanResult = figmaScanResult([
      {
        url: 'https://cdn.figma.example/hero-v2?X-Amz-Signature=SHOULD_NOT_PERSIST_1',
        nodeId: '2:1',
        imageRef: 'img-2c-hero',
        name: 'hero.v2',
        figmaLayerName: 'hero.v2',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/banner?X-Amz-Signature=SHOULD_NOT_PERSIST_2',
        nodeId: '2:2',
        imageRef: 'img-2c-banner',
        name: 'Banner Art',
        figmaLayerName: 'Banner Art',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
    ], [LANE_SCOPE_ENTRY]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'first inventory performs zero CDN downloads');

    let fresh = await projectById(project.id);
    assert.equal(fresh.files.length, 2);
    for (const file of fresh.files) {
      assert.equal(file.figmaBytesDeferred, true);
      assert.equal(file.path, null);
      assert.equal(file.ext, '');
      assert.equal(file.fileId, `figma-asset:${file.figmaAssetDedupKey}`);
      assert.equal(file.name.endsWith('.png'), false, `deferred name must not guess .png: ${file.name}`);
    }
    assert.deepEqual(fresh.files.map(file => file.name).sort(), ['Banner Art', 'hero.v2']);
    assert.equal(JSON.stringify(fakeStoreInstance.data).includes('SHOULD_NOT_PERSIST'), false, 'signed CDN URLs never persist to disk');

    // Blocker 1 + Blocker 3: unrelated project write (pause/resume) + metadata refresh preserve deferred rows without stamping .png.
    await callIpc('projects:pause', project.id);
    await callIpc('projects:start-watching', project.id);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'unchanged refresh performs zero CDN downloads');
    fresh = await projectById(project.id);
    assert.equal(fresh.files.length, 2, 'deferred rows survive unrelated writes without being pruned');
    assert.deepEqual(fresh.files.map(file => file.name).sort(), ['Banner Art', 'hero.v2']);
    assert.ok(fresh.files.every(file => file.figmaBytesDeferred === true && file.path === null && file.ext === ''));

    // Skip Existing + Package downloads zero existing Figma bytes.
    const skipped = await callIpc('projects:set-existing-assets-decision', project.id, 'skip');
    assert.equal(skipped.success, true);
    assert.equal(skipped.project.excludedAssetKeys.length, 2);
    const preScan = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(preScan.error, undefined);
    assert.deepEqual(fetchedUrls, [], 'Skip Existing + Package performs zero CDN downloads');
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review.token, 'string', `review opens after Skip Existing: ${JSON.stringify(review.error)}`);
    assert.equal((review.files || []).length, 0);
    await callIpcRaw('projects:package-review-closed', project.id, review.token);
  } finally {
    fetchHandler = previousFetchHandler;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2C: fast cached path reuses verified legacy .png-mislabeled JPEG with zero CDN fetches while uncached peers stay deferred', async () => {
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Fast Cached');
    const cacheDir = projectCacheDir('figma-assets', project.id);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x11, 0x22]);
    const legacyPath = path.join(cacheDir, 'Brand_Cloud_Hero.png');
    fs.writeFileSync(legacyPath, jpegBytes, { mode: 0o600 });

    const fetchedUrls = [];
    fetchHandler = async (url) => {
      fetchedUrls.push(String(url));
      throw new Error(`Unexpected CDN fetch during fast-cached first inventory: ${url}`);
    };
    nextFigmaScanResult = figmaScanResult([
      {
        url: 'https://cdn.figma.example/cached-hero',
        nodeId: '2:10',
        imageRef: 'img-fast-hero',
        name: 'Hero',
        figmaLayerName: 'Hero',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
      {
        url: 'https://cdn.figma.example/uncached-banner',
        nodeId: '2:11',
        imageRef: 'img-fast-banner',
        name: 'Banner',
        figmaLayerName: 'Banner',
        format: null,
        figmaFileKey: 'FIG22',
        figmaFileName: 'Brand Cloud',
        figmaPageId: '1:1',
        figmaPageName: 'Page One',
      },
    ], [LANE_SCOPE_ENTRY]);

    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'zero CDN fetches for cached + deferred first inventory');
    const fresh = await projectById(project.id);
    const byId = new Map(fresh.files.map(file => [file.figmaAssetIdentity, file]));
    assert.equal(byId.get('img-fast-hero').path, legacyPath);
    assert.equal(byId.get('img-fast-hero').name, 'Hero.jpg');
    assert.equal(byId.get('img-fast-hero').ext, '.jpg');
    assert.equal(byId.get('img-fast-hero').figmaBytesDeferred, undefined);
    assert.equal(byId.get('img-fast-banner').path, null);
    assert.equal(byId.get('img-fast-banner').name, 'Banner');
    assert.equal(byId.get('img-fast-banner').ext, '');
    assert.equal(byId.get('img-fast-banner').figmaBytesDeferred, true);
  } finally {
    fetchHandler = previousFetchHandler;
  }
});

test('Phase 2C: Package-only hydration downloads only included rows (Include All and Single Include), detects extensions with collision suffixes, records provenance, and warm repeat does zero fetches', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-phase2c-hydrate-'));
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Package Hydration');
    const jpeg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xaa, 0x01]);
    const jpeg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xbb, 0x02]);
    const png3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xcc, 0x03]);
    const bytesByUrl = new Map([
      ['https://cdn.figma.example/h1', jpeg1],
      ['https://cdn.figma.example/h2', jpeg2],
      ['https://cdn.figma.example/h3', png3],
    ]);
    const fetchedUrls = [];
    fetchHandler = async (url) => {
      const bare = String(url).split('?')[0];
      fetchedUrls.push(bare);
      const buf = bytesByUrl.get(bare);
      assert.ok(buf, `unexpected URL: ${bare}`);
      return { ok: true, status: 200, buffer: async () => buf, headers: { get: () => null } };
    };
    const assets = [
      { url: 'https://cdn.figma.example/h1', nodeId: '2:1', imageRef: 'img-h1', name: 'Hero', figmaLayerName: 'Hero', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
      { url: 'https://cdn.figma.example/h2', nodeId: '2:2', imageRef: 'img-h2', name: 'Hero', figmaLayerName: 'Hero', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
      { url: 'https://cdn.figma.example/h3', nodeId: '2:3', imageRef: 'img-h3', name: 'Hero', figmaLayerName: 'Hero', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
    ];
    nextFigmaScanResult = figmaScanResult(assets, [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'first inventory downloads nothing');

    // Include All + exclude h2 -> still ZERO background downloads (Package-only hydration).
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);
    const beforeExclude = await projectById(project.id);
    const row2Id = beforeExclude.files.find(file => file.figmaAssetIdentity === 'img-h2').fileId;
    await callIpc('projects:remove-file', project.id, row2Id);
    assert.deepEqual(fetchedUrls, [], 'Include All and Single Exclude trigger zero background downloads');

    // Package #1: hydrates ONLY h1 and h3; h2 stays deferred!
    const pre1 = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(pre1.error, undefined);
    assert.deepEqual(fetchedUrls.slice().sort(), ['https://cdn.figma.example/h1', 'https://cdn.figma.example/h3'], 'only included rows hydrated');
    let fresh = await projectById(project.id);
    const row1 = fresh.files.find(file => file.figmaAssetIdentity === 'img-h1');
    const row2 = fresh.files.find(file => file.figmaAssetIdentity === 'img-h2');
    const row3 = fresh.files.find(file => file.figmaAssetIdentity === 'img-h3');
    assert.equal(row1.fileId, 'figma-asset:FIG22:img-h1', 'stable logical fileId preserved after hydration');
    assert.equal(row1.name, 'Hero.jpg');
    assert.equal(row1.figmaBytesDeferred, undefined);
    assert.equal(row2.figmaBytesDeferred, true, 'excluded row stays deferred');
    assert.equal(row2.path, null);
    assert.equal(row3.name, 'Hero.png');
    assert.equal(getProvenanceEdges(fresh, EDGE_TYPES.RESOURCE_MATERIALIZED_AS_FILE).length, 2, 'provenance recorded for hydrated rows');

    const out1 = path.join(tmpRoot, 'out1');
    const rev1 = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof rev1.token, 'string');
    const pkg1 = await callIpcRaw('projects:package', project.id, out1, rev1.token);
    assert.equal(pkg1.success, true);
    assert.equal(pkg1.copiedCount, 2);

    // Single Include h2 -> zero background downloads; Package #2 hydrates ONLY h2 and outputs collision-safe Hero.jpg + Hero_1.jpg + Hero.png.
    await callIpc('projects:start-watching', project.id);
    await callIpc('projects:remove-file', project.id, row2Id);
    assert.equal(fetchedUrls.length, 2, 'Single Include triggers zero background downloads');
    const pre2 = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(pre2.error, undefined);
    assert.deepEqual(fetchedUrls.slice(2), ['https://cdn.figma.example/h2'], 'warm h1/h3 not re-fetched; only h2 hydrated');
    const out2 = path.join(tmpRoot, 'out2');
    const rev2 = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof rev2.token, 'string');
    const pkg2 = await callIpcRaw('projects:package', project.id, out2, rev2.token);
    assert.equal(pkg2.success, true);
    assert.equal(pkg2.copiedCount, 3);
    const folder2 = packageFolder(out2, 'Phase 2C Package Hydration');
    assert.deepEqual(fs.readdirSync(path.join(folder2, 'JPG')).sort(), ['Hero.jpg', 'Hero_1.jpg']);
    assert.deepEqual(fs.readdirSync(path.join(folder2, 'PNG')).sort(), ['Hero.png']);

    // Warm repeat Package #3: zero CDN fetches.
    await callIpc('projects:start-watching', project.id);
    const fetchesBeforeWarm = fetchedUrls.length;
    const pre3 = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(pre3.error, undefined);
    assert.equal(fetchedUrls.length, fetchesBeforeWarm, 'warm repeat Package does zero CDN fetches');
  } finally {
    fetchHandler = previousFetchHandler;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2C: hydration refreshes expired 403 URL, keeps transient 500 retryable without unavailable flag, and fails closed on terminal unavailable until user excludes row', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-phase2c-unavail-'));
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Unavailable');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x01, 0x02]);
    const assets = [
      { url: 'https://cdn.figma.example/expired-good', nodeId: '2:1', imageRef: 'img-good', name: 'Good Asset', figmaLayerName: 'Good Asset', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
      { url: 'https://cdn.figma.example/vanished-ref', nodeId: '2:2', imageRef: 'img-vanished', name: 'Vanished Asset', figmaLayerName: 'Vanished Asset', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
    ];
    nextFigmaScanResult = figmaScanResult(assets, [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);

    // Phase 1: expired 403 on CDN + transient 500 on /files/FIG22/images -> retryable failure, NOT marked unavailable!
    let mode = 'transient-500';
    let refreshCalls = 0;
    fetchHandler = async (rawUrl) => {
      const url = new URL(String(rawUrl));
      if (url.pathname === '/v1/files/FIG22/images') {
        refreshCalls += 1;
        if (mode === 'transient-500') return figmaApiResponse(500, {});
        // HTTP 200 refresh returns fresh URL for img-good, omits img-vanished -> terminal unavailable!
        return figmaApiResponse(200, { meta: { images: { 'img-good': 'https://cdn.figma.example/fresh-good' } } });
      }
      if (url.pathname === '/expired-good' || url.pathname === '/vanished-ref') return figmaApiResponse(403, {});
      if (url.pathname === '/fresh-good') return { ok: true, status: 200, buffer: async () => pngBytes, headers: { get: () => null } };
      return figmaApiResponse(404, {});
    };
    const transient = await hydrateIncludedFigmaAssets(project.id);
    assert.match(String(transient.error), /could not securely retrieve all Figma assets/i, 'transient 500 fails closed with retryable error');
    let fresh = await projectById(project.id);
    assert.ok(fresh.files.every(file => file.figmaAssetUnavailable !== true), 'transient 500 never marks rows permanently unavailable');

    // Phase 2: fresh HTTP 200 /files/FIG22/images succeeds -> img-good hydrates, img-vanished is omitted -> marked figmaAssetUnavailable!
    mode = 'terminal-omitted';
    const unavailableRes = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(unavailableRes.error, 'figma_assets_unavailable', 'terminal omission returns figma_assets_unavailable');
    assert.ok(refreshCalls >= 2, 'expired 403 triggered URL refresh');
    fresh = await projectById(project.id);
    const goodRow = fresh.files.find(file => file.figmaAssetIdentity === 'img-good');
    const vanishedRow = fresh.files.find(file => file.figmaAssetIdentity === 'img-vanished');
    assert.equal(goodRow.name, 'Good Asset.png');
    assert.equal(goodRow.figmaBytesDeferred, undefined);
    assert.equal(vanishedRow.figmaAssetUnavailable, true);
    assert.equal(vanishedRow.figmaBytesDeferred, true);

    // Prepare Package Review refuses while unavailable row is still included (never silently drops included file).
    const blockedReview = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(blockedReview.token, undefined);
    assert.equal(blockedReview.error, 'figma_assets_unavailable');

    // User excludes the unavailable row -> block clears and Package succeeds with Good Asset.png!
    await callIpc('projects:remove-file', project.id, vanishedRow.fileId);
    const recoveredPre = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(recoveredPre.error, undefined);
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review.token, 'string', `review opens once unavailable row is excluded: ${JSON.stringify(review.error)}`);
    const outDir = path.join(tmpRoot, 'out');
    const pkg = await callIpcRaw('projects:package', project.id, outDir, review.token);
    assert.equal(pkg.success, true);
    assert.equal(pkg.copiedCount, 1);
  } finally {
    fetchHandler = previousFetchHandler;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 2C Approved Default 1: post-baseline manual refresh (<=50 added) downloads eagerly with real extensions; bulk expansion (>50) defers uncached rows until Package', async () => {
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Default 1 Bulk Threshold');
    establishEmptyFigmaBaseline(project.id);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x10, 0x20]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x30, 0x40]);
    const fetchedUrls = [];
    fetchHandler = async (url) => {
      const bare = String(url).split('?')[0];
      fetchedUrls.push(bare);
      const buf = bare.includes('photo') ? jpegBytes : pngBytes;
      return { ok: true, status: 200, buffer: async () => buf, headers: { get: () => null } };
    };

    // Small post-baseline refresh (2 new added assets <= 50): eager download for immediate thumbnails.
    const smallAssets = [
      { url: 'https://cdn.figma.example/photo-new', nodeId: '3:1', imageRef: 'img-small-1', name: 'New Photo', figmaLayerName: 'New Photo', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
      { url: 'https://cdn.figma.example/icon-new', nodeId: '3:2', imageRef: 'img-small-2', name: 'New Icon', figmaLayerName: 'New Icon', format: null, figmaFileKey: 'FIG22', figmaFileName: 'Brand Cloud', figmaPageId: '1:1', figmaPageName: 'Page One' },
    ];
    nextFigmaScanResult = figmaScanResult(smallAssets, [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(fetchedUrls.length, 2, 'small manual refresh downloads eagerly');
    let fresh = await projectById(project.id);
    assert.deepEqual(fresh.files.map(file => file.name).sort(), ['New Icon.png', 'New Photo.jpg']);
    assert.ok(fresh.files.every(file => !file.figmaBytesDeferred && typeof file.path === 'string'));

    // Bulk post-baseline expansion (51 new assets > 50 threshold): defers uncached rows until Package.
    fetchedUrls.length = 0;
    const bulkAssets = Array.from({ length: 51 }, (_, index) => ({
      url: `https://cdn.figma.example/bulk-${index}`,
      nodeId: `4:${index}`,
      imageRef: `img-bulk-${index}`,
      name: `Bulk Asset ${index}`,
      figmaLayerName: `Bulk Asset ${index}`,
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    }));
    nextFigmaScanResult = figmaScanResult([...smallAssets, ...bulkAssets], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.deepEqual(fetchedUrls, [], 'bulk >50 post-baseline arrival defers CDN downloads until Package');
    fresh = await projectById(project.id);
    assert.equal(fresh.files.length, 53);
    const bulkRows = fresh.files.filter(file => String(file.figmaAssetIdentity || '').startsWith('img-bulk-'));
    assert.equal(bulkRows.length, 51);
    assert.ok(bulkRows.every(file => file.figmaBytesDeferred === true && file.path === null && file.ext === ''));
  } finally {
    fetchHandler = previousFetchHandler;
  }
});

test('Phase 2C: hydration runs outside scanInFlight and refuses prepare-package-review with figma_still_reading while in flight', async () => {
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Hydration In Flight');
    const asset = {
      url: 'https://cdn.figma.example/slow-hydrate',
      nodeId: '5:1',
      imageRef: 'img-slow-hydrate',
      name: 'Slow Asset',
      figmaLayerName: 'Slow Asset',
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    };
    nextFigmaScanResult = figmaScanResult([asset], [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);

    const gate = setGatedFigmaDownloadResponse('slow hydrated bytes');
    const preScanPromise = callIpc('projects:pre-package-scan', project.id);
    await gate.started;
    const duringReview = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(duringReview.token, undefined);
    assert.equal(duringReview.error, 'figma_still_reading', 'prepare-package-review refuses cleanly while hydration runs');
    assert.equal(Array.isArray(duringReview.files), false, 'inventory-free while hydrating');
    gate.release();
    const preResult = await preScanPromise;
    assert.equal(preResult.error, undefined);
    const review = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(typeof review.token, 'string', 'Package Review opens once hydration finishes');
    await callIpcRaw('projects:package-review-closed', project.id, review.token);
  } finally {
    fetchHandler = previousFetchHandler;
  }
});

test('Phase 2C Blocker 3: post-scan bulk hydration returns running promptly without waiting an extra 10 s slice and finishes on the next relay turn', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-phase2c-post-scan-relay-'));
  const previousFetchHandler = fetchHandler;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Post-Scan Relay');
    const readEntry = { ...LANE_SCOPE_ENTRY, readDecision: 'read' };
    // Establish an included baseline with 1 initial asset hydrated cleanly.
    setFigmaDownloadResponse('initial hydrated asset');
    nextFigmaScanResult = figmaScanResult([laneAsset('seed')], [readEntry]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);
    assert.equal((await hydrateIncludedFigmaAssets(project.id)).error, undefined);

    // Pre-package scan itself now discovers 51 new uncached assets (> 50 bulk threshold),
    // which defer during the scan and kick off post-scan hydration.
    const bulkAssets = Array.from({ length: 51 }, (_, index) => ({
      url: `https://cdn.figma.example/post-scan-bulk-${index}`,
      nodeId: `9:${index}`,
      imageRef: `img-post-scan-bulk-${index}`,
      name: `Bulk Post ${index}`,
      figmaLayerName: `Bulk Post ${index}`,
      format: null,
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    }));
    nextFigmaScanResult = figmaScanResult([laneAsset('seed'), ...bulkAssets], [readEntry]);

    const gate = setGatedFigmaDownloadResponse('bulk post-scan bytes');
    const startedAt = Date.now();
    const firstPreScan = await callIpc('projects:pre-package-scan', project.id);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(firstPreScan?.figmaImport?.outcome, 'running', 'post-scan hydration must return running immediately');
    assert.equal(firstPreScan?.figmaImport?.phase, 'hydrating');
    assert.ok(elapsedMs < 3000, `post-scan hydration must not stack a 10 s wait after the scan (elapsed=${elapsedMs} ms)`);

    // While hydration is still gated, prepare-package-review fails closed.
    await gate.started;
    const whileRunning = await callIpcRaw('projects:prepare-package-review', project.id);
    assert.equal(whileRunning.error, 'figma_still_reading');

    // Release downloads and let the renderer relay loop rejoin via projects:pre-package-scan.
    gate.release();
    const finishedScan = await hydrateIncludedFigmaAssets(project.id);
    assert.equal(finishedScan.error, undefined);

    const outputDir = path.join(tmpRoot, 'out');
    const packaged = await callIpc('projects:package', project.id, outputDir);
    assert.equal(packaged.success, true);
    assert.equal(packaged.copiedCount, 52);
  } finally {
    fetchHandler = previousFetchHandler;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Phase 2C follow-up to #450: each download of a Package hydration checks the
// run without reading the whole project store (the full check, which reads it,
// runs once per batch and before every write), and a pause ends a hydration
// bound to its Watch activation at once, aborting the download in flight.
// This suite's store keeps every project in one list, so each full check is one
// read of 'projects'; the reads are counted while the resumed hydration runs.
test('Phase 2C: Package hydration reads the project store per batch, not per download, and a pause aborts its in-flight download at once', async () => {
  const COUNT = 400;
  const HOLD_AT = 30;
  const previousFetchHandler = fetchHandler;
  const previousHistory = recordFakeStoreHistory;
  recordFakeStoreHistory = false;
  let projectReads = 0;
  const countingGet = function countingGet(key, fallback) {
    if (key === 'projects') projectReads += 1;
    return FakeStore.prototype.get.call(this, key, fallback);
  };
  const urlOf = index => `https://cdn.figma.example/hydrate-${index}.png`;
  // URLs read hydrate-N; cache files take the row's stem (Brand_Cloud_Hydrate_N).
  const indexOf = name => { const match = /hydrate[_-](\d+)/i.exec(name); return match ? Number(match[1]) : null; };
  const pngBytes = key => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(key)]);
  const fetchCounts = new Map();
  const unexpectedUrls = [];
  let fetches = 0;
  let firstFetchReads = null;
  let lastFetchReads = null;
  let held = null;
  let resolveHeldReached = null;
  const heldReached = new Promise(resolve => { resolveHeldReached = resolve; });
  let firstPackage = null;
  try {
    const project = await createLinkedFigmaProject('Phase 2C Hydration Reads');
    fetchHandler = async (rawUrl, init) => {
      const key = String(rawUrl).split('?')[0];
      if (indexOf(key) === null) unexpectedUrls.push(key);
      fetchCounts.set(key, (fetchCounts.get(key) || 0) + 1);
      fetches += 1;
      if (firstFetchReads === null) firstFetchReads = projectReads;
      lastFetchReads = projectReads;
      if (fetches === HOLD_AT && !held) {
        // Held until its signal aborts (or the test ends).
        await new Promise((resolve, reject) => {
          const signal = init && init.signal;
          held = { signal, release: resolve };
          if (signal) {
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          }
          resolveHeldReached();
        });
      }
      await new Promise(resolve => originalSetTimeout(resolve, 0));
      return { ok: true, status: 200, buffer: async () => pngBytes(key), headers: { get: () => null } };
    };
    nextFigmaScanResult = figmaScanResult(Array.from({ length: COUNT }, (_, index) => ({
      url: `${urlOf(index)}?token=SHOULD_NOT_APPEAR_TOKEN`,
      nodeId: `hydrate-ref-${index}`,
      imageRef: `hydrate-ref-${index}`,
      name: `Hydrate ${index}`,
      format: 'png',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    })), [LANE_SCOPE_ENTRY]);
    assert.equal((await callIpc('figma:scan-project', project.id)).success, true);
    assert.equal(fetches, 0, 'the first inventory defers every asset');
    assert.equal((await callIpc('projects:set-existing-assets-decision', project.id, 'include')).success, true);
    const beforePackage = await projectById(project.id);
    assert.equal(beforePackage.files.filter(file => file.source === 'figma-auto' && file.figmaBytesDeferred === true).length, COUNT);
    assert.equal(beforePackage.status, 'watching', 'the hydration below is bound to this Watch activation');

    // Package, then Pause while one download is in flight.
    firstPackage = callIpc('projects:pre-package-scan', project.id);
    await heldReached;
    assert.ok(held.signal, 'the hydration download carries an abort signal');
    assert.equal(held.signal.aborted, false);
    await callIpc('projects:pause', project.id);
    assert.equal(held.signal.aborted, true, 'pausing aborts the in-flight hydration download at once');
    const fetchesAfterPause = fetches;
    await firstPackage;
    firstPackage = null;
    await new Promise(resolve => originalSetTimeout(resolve, 50));
    assert.equal(fetches, fetchesAfterPause, 'no download starts after the pause');
    const cacheDir = projectCacheDir('figma-assets', project.id);
    const storedAtPause = new Set(
      (fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []).map(indexOf).filter(index => index !== null)
    );
    assert.ok(storedAtPause.size > 0 && storedAtPause.size < COUNT, `part of the bytes landed before the pause (${storedAtPause.size})`);

    // Watch again and Package: the rest hydrate, counting whole-store reads.
    await callIpc('projects:start-watching', project.id);
    const fetchesBeforeResume = fetches;
    firstFetchReads = null;
    lastFetchReads = null;
    fakeStoreInstance.get = countingGet;
    const readsAtResume = projectReads;
    const resumed = await hydrateIncludedFigmaAssets(project.id);
    delete fakeStoreInstance.get;
    assert.equal(resumed && resumed.error, undefined, `resumed hydration succeeded: ${JSON.stringify(resumed && resumed.error)}`);
    const resumedFetches = fetches - fetchesBeforeResume;
    assert.ok(resumedFetches > 0 && firstFetchReads !== null && lastFetchReads !== null, 'the resumed Package downloaded the rest');
    const readsWhileDownloading = lastFetchReads - firstFetchReads;
    const readsUntilLastDownload = lastFetchReads - readsAtResume;
    assert.ok(readsWhileDownloading * 2 < resumedFetches,
      `${readsWhileDownloading} whole-store reads while ${resumedFetches} assets downloaded (the full check runs per batch, not per download)`);
    assert.ok(readsUntilLastDownload < resumedFetches,
      `${readsUntilLastDownload} whole-store reads from Package to the last download for ${resumedFetches} downloads (the cached-row pass checks per batch too)`);

    assert.deepEqual(unexpectedUrls, [], 'only asset bytes were requested');
    const finalRows = (await projectById(project.id)).files.filter(file => file.source === 'figma-auto');
    assert.equal(finalRows.length, COUNT, 'every Figma row remains');
    assert.equal(finalRows.filter(file => file.figmaBytesDeferred === true || !file.path).length, 0, 'every row is hydrated with a disk path');
    assert.equal(finalRows.filter(file => file.ext !== '.png').length, 0, 'every row keeps its detected format');
    // Zero re-downloads: nothing stored before the pause is fetched again; the
    // only repeats are downloads in flight at the pause (at most one per lane).
    assert.equal(fetchCounts.size, COUNT, 'every asset was requested');
    const refetched = [...fetchCounts.entries()].filter(([, count]) => count > 1).map(([url]) => indexOf(url));
    assert.equal(refetched.filter(index => storedAtPause.has(index)).length, 0, 'no stored asset is fetched again');
    assert.ok(refetched.length >= 1 && refetched.length <= 4, `${refetched.length} in-flight downloads were repeated`);
  } finally {
    if (held && typeof held.release === 'function') held.release();
    if (firstPackage) await firstPackage.catch(() => {});
    if (fakeStoreInstance && Object.prototype.hasOwnProperty.call(fakeStoreInstance, 'get')) delete fakeStoreInstance.get;
    fetchHandler = previousFetchHandler;
    recordFakeStoreHistory = previousHistory;
  }
});
