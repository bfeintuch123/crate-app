'use strict';

// Persistent NDJSON-over-stdio client for Crate's native Apple Silicon Swift helper
// (`native/bin/crate-helper`). Falls back transparently when the native binary is
// not present or disabled via `CRATE_DISABLE_NATIVE_HELPER=1`.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEV_BINARY_PATH = path.resolve(__dirname, '..', 'native', 'bin', 'crate-helper');
// Mirror the Swift serial queue. Only admitted work gets a transport timer.
// A backlog must never kill the shared process just because a request waited.
const HEAVY_OPS = new Set(['parse_psd', 'extract_psd_embedded', 'parse_pdf_ai']);
const MAX_WAITING_HEAVY_OPS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_STDOUT_LINE_BYTES = 64 * 1024 * 1024;
const MAX_STDOUT_LINE_CHARS = MAX_STDOUT_LINE_BYTES;
// SIGTERM first so the helper can drain; SIGKILL only if it is still alive.
const TERMINATE_GRACE_MS = 500;
// isAvailable() runs before every watcher tick; one lstat per window is enough.
const AVAILABILITY_CACHE_MS = 2000;
// Crash-loop backoff: this many unexpected exits inside the window pauses the
// helper (callers use their shell fallbacks) for an exponentially growing time.
const CRASH_LOOP_EXIT_LIMIT = 3;
const CRASH_LOOP_WINDOW_MS = 30_000;
const CRASH_LOOP_BASE_BACKOFF_MS = 1000;
const CRASH_LOOP_MAX_BACKOFF_MS = 60_000;

// FSEvents watcher stream. One event is one path and a few numbers.
const MAX_FSEVENTS_LINE_BYTES = 64 * 1024;
const FSEVENTS_REQUEST_TIMEOUT_MS = 5000;
const FSEVENTS_FILE_KINDS = new Set(['created', 'renamed', 'cloned', 'modified', 'removed']);
const FSEVENTS_RESCAN_REASONS = new Set([
  'kernel_dropped', 'user_dropped', 'root_changed', 'event_ids_wrapped', 'must_scan_subdirs', 'directory',
]);
// A path's events settle for this long, so an atomic save (remove, then rename
// into place) is one change. chokidar's `atomic` window is the same length.
const FSEVENTS_SETTLE_MS = 100;
const FSEVENTS_MAX_PENDING_PATHS = 4096;
const FSEVENTS_MAX_KEYNOTE_CHILD_DEPTH = 4;
const FSEVENTS_MAX_KNOWN_PATHS = 4096;
// A reconcile reads directories only as deep as chokidar would, and stops at
// whichever of these limits it reaches first.
const FSEVENTS_RECONCILE_DELAY_MS = 250;
const FSEVENTS_RECONCILE_MAX_TARGETS = 64;
const FSEVENTS_RECONCILE_LIMITS = Object.freeze({
  maxDirectories: 2000, maxEntries: 50_000, maxFiles: 1000, maxMs: 10_000,
});
const FSEVENTS_CONFIG_RETRY_MS = 1000;

// Sends SIGTERM, then SIGKILL after the grace period if the child has neither
// exited nor been reaped. The escalation timer never keeps Node alive.
function terminateChild(child, graceMs = TERMINATE_GRACE_MS) {
  if (!child) return;
  const alive = () => child.exitCode === null && child.signalCode === null;
  if (!alive()) return;
  try { child.kill('SIGTERM'); } catch (_) {}
  const timer = setTimeout(() => {
    if (!alive()) return;
    try { child.kill('SIGKILL'); } catch (_) {}
  }, graceMs);
  if (typeof timer.unref === 'function') timer.unref();
  if (typeof child.once === 'function') child.once('exit', () => clearTimeout(timer));
}

function isExecutableRegularFile(candidatePath) {
  if (typeof candidatePath !== 'string' || !path.isAbsolute(candidatePath)) return false;
  try {
    const stat = fs.lstatSync(candidatePath);
    return stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

/**
 * Resolve the native Apple Silicon Swift helper binary across both:
 *   1. Packaged Electron `.app` builds (`Contents/Resources/native/crate-helper`,
 *      outside `app.asar` because Mach-O binaries cannot be spawned from ASAR),
 *   2. Dev/worktree checkouts (`native/bin/crate-helper`).
 */
function resolveNativeHelperBinaryPath(explicitPath = null) {
  if (typeof explicitPath === 'string' && explicitPath.length > 0) {
    return explicitPath;
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
    const packagedCandidate = path.join(process.resourcesPath, 'native', 'crate-helper');
    if (isExecutableRegularFile(packagedCandidate)) {
      return packagedCandidate;
    }
  }
  // Never honor CRATE_NATIVE_HELPER_PATH inside Electron runtimes (packaged or dev Electron).
  if (!(process.versions && process.versions.electron)) {
    const envOverride = process.env.CRATE_NATIVE_HELPER_PATH;
    if (typeof envOverride === 'string' && isExecutableRegularFile(envOverride)) {
      return envOverride;
    }
  }
  return DEV_BINARY_PATH;
}

const DEFAULT_BINARY_PATH = resolveNativeHelperBinaryPath();

class NativeHelperClient {
  constructor(binaryPath = null, { maxStdoutLineBytes = null, maxStdoutLineChars = null } = {}) {
    this.explicitBinaryPath = binaryPath;
    this.binaryPath = resolveNativeHelperBinaryPath(binaryPath);
    const validBytes = Number.isInteger(maxStdoutLineBytes) && maxStdoutLineBytes > 0
      ? maxStdoutLineBytes
      : null;
    const validChars = Number.isInteger(maxStdoutLineChars) && maxStdoutLineChars > 0
      ? maxStdoutLineChars
      : null;
    this.maxStdoutLineBytes = validBytes ?? validChars ?? MAX_STDOUT_LINE_BYTES;
    this.maxStdoutLineChars = this.maxStdoutLineBytes;
    this.session = null;
    this.heavyQueue = [];
    this.heavyRunning = false;
    this.nextId = 1;
    this.availabilityCache = null;
    this.unexpectedExitTimes = [];
    this.backoffUntil = 0;
    this.backoffLevel = 0;
  }

  // Cached executable check: re-stat at most once per AVAILABILITY_CACHE_MS for
  // the same path. The platform and CRATE_DISABLE_NATIVE_HELPER checks are never
  // cached, so tests and users can switch the helper off at any time.
  _isBinaryExecutable(binaryPath) {
    const now = Date.now();
    const cached = this.availabilityCache;
    if (cached && cached.binaryPath === binaryPath && now - cached.checkedAt < AVAILABILITY_CACHE_MS) {
      return cached.available;
    }
    const available = isExecutableRegularFile(binaryPath);
    this.availabilityCache = { binaryPath, available, checkedAt: now };
    return available;
  }

  isInCrashBackoff(now = Date.now()) {
    return this.backoffUntil > now;
  }

  _recordUnexpectedExit(now = Date.now()) {
    this.unexpectedExitTimes = this.unexpectedExitTimes.filter(at => now - at < CRASH_LOOP_WINDOW_MS);
    this.unexpectedExitTimes.push(now);
    if (this.unexpectedExitTimes.length < CRASH_LOOP_EXIT_LIMIT) return;
    const backoffMs = Math.min(
      CRASH_LOOP_MAX_BACKOFF_MS,
      CRASH_LOOP_BASE_BACKOFF_MS * (2 ** Math.min(this.backoffLevel, 16))
    );
    this.backoffLevel += 1;
    this.backoffUntil = now + backoffMs;
    this.unexpectedExitTimes = [];
  }

  get child() {
    return this.session ? this.session.child : null;
  }

  isAvailable() {
    if (process.platform !== 'darwin') return false;
    if (process.env.CRATE_DISABLE_NATIVE_HELPER === '1') return false;
    if (this.isInCrashBackoff()) return false;
    if (!this.explicitBinaryPath) {
      this.binaryPath = resolveNativeHelperBinaryPath(null);
    }
    return this._isBinaryExecutable(this.binaryPath);
  }

  _ensureSession() {
    if (
      this.session &&
      !this.session.disposing &&
      this.session.child &&
      !this.session.child.killed &&
      this.session.child.exitCode === null
    ) {
      return this.session;
    }
    if (!this.isAvailable()) {
      throw new Error('native_helper_unavailable');
    }
    const child = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {},
    });
    if (typeof child.unref === 'function') child.unref();
    if (typeof child.stdin?.unref === 'function') child.stdin.unref();
    if (typeof child.stdout?.unref === 'function') child.stdout.unref();

    const session = {
      child,
      chunks: [],
      bufferBytes: 0,
      pending: new Map(),
      disposing: false,
      terminated: false,
      crashCounted: false,
    };

    const maxLineBytes = this.maxStdoutLineBytes;
    child.stdout.on('data', chunk => {
      if (session.terminated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      let start = 0;
      let nl = buf.indexOf(0x0a, start);
      while (nl >= 0) {
        const pieceLen = nl - start;
        if (session.bufferBytes + pieceLen > maxLineBytes) {
          session.chunks = [];
          session.bufferBytes = 0;
          session.disposing = true;
          terminateChild(child);
          onTerminate('native_helper_response_too_large');
          return;
        }
        const piece = buf.subarray(start, nl);
        const lineBuf = session.chunks.length > 0
          ? Buffer.concat([...session.chunks, piece], session.bufferBytes + pieceLen)
          : piece;
        session.chunks = [];
        session.bufferBytes = 0;
        const line = lineBuf.toString('utf8').trim();
        if (line) this._handleLine(session, line);
        if (session.terminated) return;
        start = nl + 1;
        nl = buf.indexOf(0x0a, start);
      }
      const tailLen = buf.length - start;
      if (tailLen > 0) {
        if (session.bufferBytes + tailLen > maxLineBytes) {
          session.chunks = [];
          session.bufferBytes = 0;
          session.disposing = true;
          terminateChild(child);
          onTerminate('native_helper_response_too_large');
          return;
        }
        session.chunks.push(start === 0 ? buf : buf.subarray(start));
        session.bufferBytes += tailLen;
      }
    });

    const onTerminate = reason => {
      if (session.terminated) return;
      session.terminated = true;
      session.chunks = [];
      session.bufferBytes = 0;
      if (this.session === session) this.session = null;
      for (const [id, entry] of [...session.pending.entries()]) {
        clearTimeout(entry.timer);
        session.pending.delete(id);
        entry.reject(new Error(reason));
      }
      this._onSessionEnd(session, reason);
    };
    session.onTerminate = onTerminate;
    // A helper that dies or fails to start while nobody asked it to stop counts
    // once toward the crash-loop backoff. Timeouts, oversized responses and
    // shutdown set `disposing` before killing it, so they never count.
    const noteUnexpectedEnd = () => {
      if (session.disposing || session.crashCounted) return;
      session.crashCounted = true;
      this._recordUnexpectedExit();
    };
    child.stdin.on('error', () => onTerminate('native_helper_stdin_error'));
    child.once('error', () => { noteUnexpectedEnd(); onTerminate('native_helper_error'); });
    child.once('exit', () => { noteUnexpectedEnd(); onTerminate('native_helper_exited'); });

    this.session = session;
    return session;
  }

  _syncRef(session) {
    const child = session && session.child;
    if (!child || session.terminated) return;
    if (session.pending.size > 0) {
      if (typeof child.ref === 'function') child.ref();
      if (typeof child.stdout?.ref === 'function') child.stdout.ref();
    } else {
      if (typeof child.unref === 'function') child.unref();
      if (typeof child.stdin?.unref === 'function') child.stdin.unref();
      if (typeof child.stdout?.unref === 'function') child.stdout.unref();
    }
  }

  _handleLine(session, line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (msg && typeof msg.event === 'string') {
      this._onSessionEvent(session, msg);
      return;
    }
    const id = msg && msg.id;
    const entry = session.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    session.pending.delete(id);
    this._syncRef(session);
    if (msg.ok === true) {
      entry.resolve(msg.result);
    } else {
      const err = new Error(typeof msg.error === 'string' ? msg.error : 'native_helper_failed');
      err.code = typeof msg.error === 'string' ? msg.error : 'native_helper_failed';
      entry.reject(err);
    }
  }

  // Only a streaming client listens for unsolicited lines and for its child's end.
  _onSessionEvent() {}
  _onSessionEnd() {}

  call(op, payload = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (!HEAVY_OPS.has(op)) return this._dispatch(op, payload, timeoutMs);
    if (this.heavyQueue.length >= MAX_WAITING_HEAVY_OPS) {
      return Promise.reject(Object.assign(new Error('native_helper_busy'), { code: 'native_helper_busy' }));
    }
    return new Promise((resolve, reject) => {
      this.heavyQueue.push({ op, payload, timeoutMs, resolve, reject });
      if (!this.heavyRunning) void this._drainHeavyQueue();
    });
  }

  async _drainHeavyQueue() {
    this.heavyRunning = true;
    try {
      while (this.heavyQueue.length) {
        const request = this.heavyQueue.shift();
        try {
          request.resolve(await this._dispatch(request.op, request.payload, request.timeoutMs));
        } catch (error) {
          request.reject(error);
        }
      }
    } finally {
      this.heavyRunning = false;
    }
  }

  _dispatch(op, payload, timeoutMs) {
    const session = this._ensureSession();
    const { child } = session;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!session.pending.has(id)) return;
        session.pending.delete(id);
        session.disposing = true;
        if (this.session === session) this.session = null;
        this._syncRef(session);
        terminateChild(child);
        reject(new Error('native_helper_timeout'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      session.pending.set(id, { resolve, reject, timer });
      this._syncRef(session);
      if (session.terminated || !child.stdin || child.stdin.destroyed) {
        session.onTerminate('native_helper_stdin_error');
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`, writeErr => {
          if (writeErr) session.onTerminate('native_helper_stdin_error');
        });
      } catch (error) {
        clearTimeout(timer);
        session.pending.delete(id);
        this._syncRef(session);
        session.onTerminate('native_helper_stdin_error');
        reject(error);
      }
    });
  }

  ping() {
    return this.call('ping');
  }

  parsePsd(filePath, { includeDigest = false, includeEmbeddedDigests = false, maxFileBytes = null, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    const payload = { filePath, includeDigest };
    if (includeEmbeddedDigests) payload.includeEmbeddedDigests = true;
    if (maxFileBytes !== null && maxFileBytes !== undefined) {
      payload.maxFileBytes = maxFileBytes;
    }
    return this.call('parse_psd', payload, timeoutMs);
  }

  extractPsdEmbedded(params, timeoutMs = 30_000) {
    return this.call('extract_psd_embedded', params, timeoutMs);
  }

  parsePdfAi(filePath, { includeDigest = false, decompressStreams = true, maxFileBytes = null, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    const payload = { filePath, includeDigest, decompressStreams };
    if (maxFileBytes !== null && maxFileBytes !== undefined) {
      payload.maxFileBytes = maxFileBytes;
    }
    return this.call('parse_pdf_ai', payload, timeoutMs);
  }

  sha256File(filePath, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    return this.call('sha256_file', { filePath }, timeoutMs);
  }

  cloneVerifiedFile(params, timeoutMs = 30_000) {
    return this.call('clone_verified_file', params, timeoutMs);
  }

  listFonts(timeoutMs = 10_000) {
    return this.call('list_fonts', {}, timeoutMs);
  }

  resolveFonts(names, timeoutMs = 10_000) {
    if (!Array.isArray(names) || names.length > 2000 ||
        names.some(name => typeof name !== 'string' || !name || name.length > 255 || name.includes('\0'))) {
      return Promise.reject(new Error('invalid_font_request'));
    }
    return this.call('resolve_fonts', { names }, timeoutMs);
  }

  runningApps(keywords = [], timeoutMs = 3000, { caseSensitive = false } = {}) {
    return this.call('running_apps', { keywords, caseSensitive: Boolean(caseSensitive) }, timeoutMs);
  }

  // `allowedPrefixes` and `excludedSubstrings` are optional Swift-side filters.
  // Only pass a non-empty `allowedPrefixes` when the caller has no consumer that
  // needs paths outside those prefixes (see main.js pollLsofForProjectCore).
  // `includeVmRegions: false` skips PROC_PIDREGIONPATHINFO on intermediate ticks.
  openFiles(pids = [], extensions = [], timeoutMs = 5000, {
    allowedPrefixes = [],
    excludedSubstrings = [],
    includeVmRegions = true,
  } = {}) {
    const payload = { pids, extensions };
    if (Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0) payload.allowedPrefixes = allowedPrefixes;
    if (Array.isArray(excludedSubstrings) && excludedSubstrings.length > 0) payload.excludedSubstrings = excludedSubstrings;
    if (includeVmRegions === false) payload.includeVmRegions = false;
    return this.call('open_files', payload, timeoutMs);
  }

  readLastUsedXattrs(paths = [], timeoutMs = 2000) {
    return this.call('read_last_used_xattr', { paths }, timeoutMs);
  }

  mdItemAttrs(paths = [], attributes = [], timeoutMs = 2000) {
    return this.call('md_item_attrs', { paths, attributes }, timeoutMs);
  }

  async shutdown() {
    for (const request of this.heavyQueue.splice(0)) request.reject(new Error('native_helper_shutdown'));
    const session = this.session;
    if (!session || !session.child) return;
    const { child } = session;
    session.disposing = true;
    this.session = null;
    if (typeof child.ref === 'function') child.ref();
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once('exit', finish);
      const timer = setTimeout(() => {
        terminateChild(child);
        finish();
      }, 250);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        child.stdin.write(`${JSON.stringify({ id: this.nextId++, op: 'shutdown' })}\n`);
        child.stdin.end();
      } catch (_) {
        terminateChild(child);
        finish();
      }
    });
  }
}

// One untrusted event line as a plain, validated object, or null to drop it.
function parseFsEventsMessage(msg) {
  const usablePath = value => typeof value === 'string' && value.length > 1 && value.length <= 4096 &&
    value.startsWith('/') && !value.includes('\0');
  const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  if (!msg || typeof msg !== 'object') return null;
  if (msg.event === 'rescan') {
    if (!FSEVENTS_RESCAN_REASONS.has(msg.reason)) return null;
    if (msg.path !== null && !usablePath(msg.path)) return null;
    return { type: 'rescan', reason: msg.reason, path: msg.path };
  }
  if (msg.event !== 'file' || !usablePath(msg.path) || typeof msg.exists !== 'boolean' || !Array.isArray(msg.kinds)) return null;
  return {
    type: 'file',
    path: msg.path,
    exists: msg.exists,
    kinds: msg.kinds.filter(kind => FSEVENTS_FILE_KINDS.has(kind)),
    signature: msg.exists && typeof msg.ino === 'string' && finite(msg.size) !== null && finite(msg.mtimeMs) !== null
      ? fileSignature(msg)
      : null,
    lastUsedMs: finite(msg.lastUsedMs),
  };
}

// A stat is a hint for coalescing overlapping reports, never proof of a scan.
function fileSignature({ ino, size, mtimeNs, mtimeMs, ctimeNs, ctimeMs }) {
  const time = (ns, ms) => typeof ns === 'bigint' || (typeof ns === 'string' && /^-?\d{1,20}$/.test(ns))
    ? String(ns) : Number.isFinite(ms) ? `${ms}ms` : '?';
  return `${ino}:${size}:${time(mtimeNs, mtimeMs)}:${time(ctimeNs, ctimeMs)}`;
}

/**
 * Owns the helper process that streams file events. It is never used for other
 * requests, so a stream cannot hold up a parse, hash or process read, and a
 * timeout there cannot end the stream. It holds one stream at a time.
 */
class FsEventsClient extends NativeHelperClient {
  constructor(binaryPath = null, { maxStdoutLineBytes = MAX_FSEVENTS_LINE_BYTES } = {}) {
    super(binaryPath, { maxStdoutLineBytes });
    this.opening = false;
  }

  // A lost stream process is replaced only by openStream, never by a request.
  _ensureSession() {
    const { session } = this;
    if (session && !session.disposing && !session.terminated && session.child.exitCode === null) return session;
    if (!this.opening) throw new Error('fsevents_stream_closed');
    return super._ensureSession();
  }

  _onSessionEvent(session, msg) {
    const event = session.stream && !session.stream.closed ? parseFsEventsMessage(msg) : null;
    if (!event) return;
    try { session.stream.onEvent(event); } catch (_) {}
  }

  _onSessionEnd(session, reason) {
    session.stream?.end(reason);
  }

  /**
   * Starts a stream. `ready` settles with the first answer. `onEnd(code)` runs at
   * most once, when the stream ends without close().
   */
  openStream(config, { onEvent = () => {}, onEnd = () => {} } = {}) {
    if (this.session) void this.shutdown();
    this.opening = true;
    let session;
    try { session = this._ensureSession(); } finally { this.opening = false; }
    const request = (op, payload) => {
      if (stream.closed || this.session !== session) return Promise.reject(new Error('fsevents_stream_closed'));
      return this.call(op, payload, FSEVENTS_REQUEST_TIMEOUT_MS);
    };
    const stream = {
      closed: false,
      onEvent,
      end(reason) {
        if (stream.closed) return;
        stream.closed = true;
        onEnd(reason);
      },
      update: next => request('fsevents_update', next),
      close: () => {
        if (stream.closed) return Promise.resolve();
        stream.closed = true;
        return this.session === session ? this.shutdown() : Promise.resolve();
      },
    };
    session.stream = stream;
    stream.ready = request('fsevents_start', config);
    stream.ready.catch(() => {});
    return stream;
  }
}

/**
 * Feeds a chokidar FSWatcher from a native FSEvents stream.
 *
 * `watcher` was created with no paths. It keeps its identity, its listeners and
 * its close(), so every add/change goes through the one set of handlers its owner
 * installed, whichever source saw the file first. While the stream runs, add()
 * and unwatch() manage the stream's exact paths. If the stream cannot start or
 * ends, the same watcher takes over `roots` and the exact paths itself, for good.
 */
function attachFsEventsStream({
  client, watcher, roots, primaryExtensions, lastUsedExtensions, maxDepth = 3,
  coverageStart = Date.now(), reconcileCurrent = () => true, onReady = () => {},
  onRescan = () => {}, onFallback = () => {},
  isAccepted = () => false, onLastUsed = () => {}, log = () => {}, reconcileLimits = FSEVENTS_RECONCILE_LIMITS,
}) {
  const primary = new Set(primaryExtensions);
  const original = { add: watcher.add, unwatch: watcher.unwatch, close: watcher.close };
  const exactPaths = new Map(); // a fresh token per enrollment, including re-adds
  const known = new Map(); // recent routing hints only, oldest first
  const pending = new Map(); // path -> merged events waiting for the settle timer
  const timers = new Map(); // name -> the one timer with that name
  const targets = { moved: new Set(), dropped: new Set(), everything: false };
  let mode = 'native'; // then 'chokidar' or 'closed'
  let stream = null;
  let configDirty = false;
  let configuring = false;
  let reconciling = false;
  // Content older than this was already there, or already reported.
  let coveredSince = coverageStart;
  let cancelRead = null;
  let reading = false;
  // Resolve intentional aliases once at installation. Neither a root-changed
  // signal nor an update of exact paths grants access to a different tree.
  const bindRoot = async root => {
    const deadline = Date.now() + reconcileLimits.maxMs;
    const current = () => mode !== 'closed' && Date.now() < deadline && reconcileCurrent();
    try {
      if (!current()) return null;
      const real = await fs.promises.realpath(root);
      if (!current() || real === '/' || !path.isAbsolute(real)) return null;
      const stat = await fs.promises.lstat(real, { bigint: true });
      return current() && stat.isDirectory() ? { root, real, stat } : null;
    } catch (_) { return null; }
  };
  const bindings = new Map(roots.map(root => [root, bindRoot(root)]));

  const later = (name, delayMs, run) => {
    if (timers.has(name) || mode === 'closed') return;
    const timer = setTimeout(() => {
      timers.delete(name);
      if (mode !== 'closed') run();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(name, timer);
  };
  const emit = (event, filePath) => { if (mode !== 'closed') watcher.emit(event, filePath); };
  const isIgnored = filePath => /(^|[\/\\])\./.test(filePath) || /node_modules/.test(filePath) || path.basename(filePath).startsWith('~$');
  // Folders below the default root that holds `filePath`, or -1 outside them all.
  const depthOf = (filePath) => {
    const root = roots.find(candidate => filePath === candidate || filePath.startsWith(`${candidate}/`));
    return root === undefined ? -1 : filePath.slice(root.length).split('/').filter(Boolean).length;
  };
  const isInRoots = filePath => { const depth = depthOf(filePath); return depth >= 1 && depth <= maxDepth + 1; };
  const isAdmitted = filePath => path.resolve(filePath) === filePath && !isIgnored(filePath) &&
    (exactPaths.has(filePath) || isInRoots(filePath));
  const isKeynote = value => primary.has('.key') && path.extname(value).toLowerCase() === '.key';
  // Swift has checked the physical child. Apply enrollment and depth to the
  // enclosing document, never feed its images to the last-used observer.
  const bundleOf = filePath => {
    if (!primary.has('.key') || !/\.key\//i.test(filePath)) return null;
    const parts = filePath.split('/');
    for (let i = 1; i < parts.length - 1; i++) {
      if (!isKeynote(parts[i])) continue;
      const bundle = parts.slice(0, i + 1).join('/');
      if (isAdmitted(bundle)) return bundle;
    }
    return null;
  };
  const config = () => ({
    roots: [...roots], exactPaths: [...exactPaths.keys()], primaryExtensions: [...primary],
    lastUsedExtensions: [...lastUsedExtensions], maxDepth,
  });

  // Routes one settled file. `isNew` is whether it may be new to its folder.
  const route = (filePath, signature, isNew, { fromWalk = false, observedAt = Date.now() } = {}) => {
    if (!isAdmitted(filePath)) return;
    const previous = known.get(filePath);
    // emit() cannot acknowledge asynchronous admission. Coalesce only the
    // immediate burst (including its overlapping recovery pass), never renew
    // the window on a duplicate or suppress a later retry.
    if (fromWalk && pending.has(filePath)) return;
    const overlapMs = fromWalk ? 2 * FSEVENTS_RECONCILE_DELAY_MS : FSEVENTS_SETTLE_MS;
    // Compare arrival to the last emission. Waiting for the next settle timer
    // can itself consume the entire live coalescing window.
    if (signature !== null && previous?.signature === signature && observedAt - previous.at <= overlapMs) return;
    known.delete(filePath);
    known.set(filePath, { signature, at: Date.now() });
    if (known.size > FSEVENTS_MAX_KNOWN_PATHS) known.delete(known.keys().next().value);
    const firstOrRetry = !previous || previous.signature === signature;
    emit(isNew && firstOrRetry && !isAccepted(filePath) ? 'add' : 'change', filePath);
  };

  const flush = () => {
    const settled = [...pending];
    pending.clear();
    for (const [filePath, entry] of settled) {
      if (!isAdmitted(filePath)) continue;
      if (entry.exists) {
        route(filePath, entry.signature, entry.isNew && !entry.wentAway, { observedAt: entry.observedAt });
        continue;
      }
      known.delete(filePath);
      emit('unlink', filePath);
    }
  };

  const onFile = (event) => {
    if (isIgnored(event.path) || path.resolve(event.path) !== event.path) return;
    const bundle = bundleOf(event.path);
    if (bundle) {
      const children = event.path.slice(bundle.length + 1).split('/');
      if (children.length > FSEVENTS_MAX_KEYNOTE_CHILD_DEPTH || children.some(name => name.startsWith('~$'))) return;
    }
    const filePath = bundle || event.path;
    const ext = path.extname(filePath).toLowerCase();
    if (!isAdmitted(filePath)) return;
    if (!bundle && event.lastUsedMs !== null && event.exists && lastUsedExtensions.has(ext)) onLastUsed(filePath, event.lastUsedMs);
    if (event.kinds.length === 0 || !primary.has(ext)) return;
    if (!pending.has(filePath) && pending.size >= FSEVENTS_MAX_PENDING_PATHS) { requestReconcile(null); return; }
    const entry = pending.get(filePath) || { isNew: false, wentAway: false };
    entry.isNew ||= !bundle && event.kinds.some(kind => kind === 'created' || kind === 'renamed' || kind === 'cloned');
    entry.wentAway ||= !bundle && !event.exists;
    entry.exists = !!bundle || event.exists;
    entry.signature = event.signature;
    entry.observedAt = Date.now();
    pending.set(filePath, entry);
    later('settle', FSEVENTS_SETTLE_MS, flush);
  };

  // `directory` null means the events lost could have been anywhere.
  function requestReconcile(directory, moved = false) {
    const set = moved ? targets.moved : targets.dropped;
    if (directory === null || set.size >= FSEVENTS_RECONCILE_MAX_TARGETS) targets.everything = true;
    else set.add(directory);
    if (!reconciling) later('reconcile', FSEVENTS_RECONCILE_DELAY_MS, () => { void reconcile(); });
  }

  async function reconcile() {
    reconciling = true;
    const startedAt = Date.now();
    const moved = [...targets.moved];
    const everything = targets.everything;
    const dropped = everything ? [...roots] : [...targets.dropped];
    targets.moved.clear();
    targets.dropped.clear();
    targets.everything = false;
    const budget = { directories: 0, entries: 0, files: 0, deadline: startedAt + reconcileLimits.maxMs };
    let complete = true;
    const active = () => mode !== 'closed' && Date.now() < budget.deadline && reconcileCurrent();
    const within = () => active() && !reading && budget.entries < reconcileLimits.maxEntries &&
      budget.files < reconcileLimits.maxFiles;
    const canOpen = () => within() && budget.directories < reconcileLimits.maxDirectories;
    const closeDir = dir => { if (dir) void dir.close().catch(() => {}); };
    // Node cannot cancel an in-flight lstat. Bound the caller's wait and keep
    // the slot occupied until the OS returns, even across subsequent passes.
    const read = async (start, discard = null) => {
      if (!within()) { complete = false; return null; }
      reading = true;
      let expired = false;
      let timer;
      const stop = new Promise(resolve => {
        cancelRead = () => { expired = true; resolve(null); };
        timer = setTimeout(cancelRead, Math.max(0, budget.deadline - Date.now()));
        timer.unref?.();
      });
      try {
        let operation;
        try { operation = start(); } catch (_) { reading = false; return null; }
        const io = Promise.resolve(operation).catch(() => null).then(value => {
          reading = false;
          if (expired) discard?.(value);
          return value;
        });
        const result = await Promise.race([io, stop]);
        if (expired || !active()) {
          complete = false;
          if (!expired) discard?.(result);
          return null;
        }
        return result;
      } finally {
        clearTimeout(timer);
        cancelRead = null;
      }
    };
    const statOf = value => read(() => fs.promises.lstat(value, { bigint: true }));
    const realOf = value => read(() => fs.promises.realpath(value));
    const sameDirectory = (stat, expected) => stat?.isDirectory() && stat.dev != null && stat.ino != null &&
      stat.dev === expected.dev && stat.ino === expected.ino;
    const reported = new Set();
    const report = (filePath, stat, movedHere) => {
      if (!active() || reported.has(filePath) || !isAdmitted(filePath)) return;
      const born = Number(stat.birthtimeMs) >= coveredSince;
      const recent = born || Number(stat.mtimeMs) >= coveredSince;
      if (!movedHere && !recent && !(Number(stat.ctimeMs) >= coveredSince && isAccepted(filePath))) return;
      reported.add(filePath);
      route(filePath, fileSignature(stat), movedHere || born, { fromWalk: true });
    };
    // Only the configured alias may resolve differently. Walk its pinned
    // physical tree, checking both the name and inode around each open.
    const walk = async (start, isMoved, binding, enrolled = () => true) => {
      if (!binding || !enrolled()) return;
      const { root, real, stat: rootStat } = binding;
      const physical = name => path.join(real, path.relative(root, name));
      const queue = [{ directory: start, bundle: isKeynote(start) ? start : null }];
      while (queue.length > 0 && enrolled()) {
        if (!canOpen()) { complete = false; return; }
        const { directory, bundle } = queue.shift();
        const depth = depthOf(directory);
        if (isIgnored(directory) || path.resolve(directory) !== directory) continue;
        if (bundle ? !isAdmitted(bundle) : depth < 0 || depth > maxDepth) continue;
        const target = physical(directory);
        if (target !== real && !target.startsWith(real + path.sep)) continue;
        budget.directories += 1;
        const valid = async () => enrolled() && await realOf(directory) === target && enrolled() &&
          sameDirectory(await statOf(real), rootStat) && enrolled();
        if (!await valid()) continue;
        const before = await statOf(target);
        if (!before?.isDirectory() || !enrolled() || await realOf(target) !== target || !enrolled()) continue;
        const dir = await read(() => fs.promises.opendir(target), closeDir);
        if (!dir) continue;
        try {
          if (!await valid() || !sameDirectory(await statOf(target), before)) continue;
          if (bundle === directory && enrolled()) report(bundle, before, isMoved);
          while (enrolled()) {
            if (!within()) { complete = false; return; }
            const item = await read(() => dir.read());
            if (!item || !enrolled()) break;
            const itemPath = path.join(directory, item.name);
            if (isIgnored(itemPath)) { budget.entries += 1; continue; }
            if (item.isDirectory()) {
              const owner = bundle || (isKeynote(item.name) ? itemPath : null);
              if (owner ? path.relative(owner, itemPath).split(path.sep).length < FSEVENTS_MAX_KEYNOTE_CHILD_DEPTH : depth < maxDepth) {
                queue.push({ directory: itemPath, bundle: owner });
              }
            } else if (item.isFile() && (bundle || primary.has(path.extname(item.name).toLowerCase()))) {
              const candidate = physical(itemPath);
              if (await realOf(itemPath) === candidate && enrolled()) {
                const stat = await statOf(candidate);
                if (stat?.isFile() && await valid() && sameDirectory(await statOf(target), before) && enrolled()) {
                  report(bundle || itemPath, stat, isMoved);
                }
              }
              budget.files += 1;
            }
            budget.entries += 1;
          }
        } finally { closeDir(dir); }
      }
    };
    try {
      for (const [exactPath, token] of [...exactPaths]) {
        if (!canOpen()) { complete = false; break; }
        if (!everything && !dropped.some(directory => exactPath.startsWith(directory + path.sep))) continue;
        const enrolled = () => exactPaths.get(exactPath) === token && active();
        if (!enrolled() || !isAdmitted(exactPath) || !primary.has(path.extname(exactPath).toLowerCase())) continue;
        // Enrollment supplies canonical physical paths, including for aliases.
        // Charge even a missing or invalid path against this pass.
        let stat;
        try {
          if (await realOf(exactPath) !== exactPath || !enrolled()) continue;
          stat = await statOf(exactPath);
          if (!stat || !enrolled() || await realOf(exactPath) !== exactPath || !enrolled()) continue;
        } finally { budget.files += 1; }
        if (stat.isFile()) report(exactPath, stat, false);
        else if (isKeynote(exactPath) && stat.isDirectory()) {
          await walk(exactPath, false, { root: exactPath, real: exactPath, stat }, enrolled);
        }
      }
      for (const directories of [moved, dropped]) {
        for (const directory of directories) {
          if (!canOpen()) { complete = false; break; }
          if (isIgnored(directory) || path.resolve(directory) !== directory) continue;
          const root = roots.find(name => directory === name || directory.startsWith(name + path.sep));
          if (!root) continue;
          const binding = await read(() => bindings.get(root));
          await walk(bundleOf(directory) || directory, directories === moved, binding);
        }
      }
      if (everything && complete) coveredSince = Math.max(coveredSince, startedAt - 1000);
      if (!complete && mode !== 'closed') log('reconcile_limit');
    } finally {
      reconciling = false;
      if (targets.everything || targets.moved.size > 0 || targets.dropped.size > 0) {
        // Idle at least as long as the last pass took, so a burst of dropped
        // events cannot keep the disk busy.
        later('reconcile', Math.max(FSEVENTS_RECONCILE_DELAY_MS, Date.now() - startedAt), () => { void reconcile(); });
      }
    }
  }

  // Applies the current roots and exact paths. Changes made meanwhile are sent
  // together in the next request.
  async function configure() {
    configDirty = true;
    if (configuring) return;
    configuring = true;
    try {
      await null; // paths added in the same turn belong to the first request
      while (configDirty && mode === 'native') {
        configDirty = false;
        if (!stream) {
          stream = client.openStream(config(), { onEvent, onEnd: useChokidar });
          await stream.ready;
          if (mode === 'native') {
            try { onReady(); } catch {}
          }
          // The helper's first event ID was sampled after watcher installation.
          if (mode === 'native' && reconcileCurrent()) requestReconcile(null);
        } else {
          await stream.update(config());
        }
      }
    } catch (error) {
      useChokidar(error?.message);
    } finally { configuring = false; }
  }

  function onEvent(event) {
    if (mode !== 'native') return;
    if (event.type === 'file') { onFile(event); return; }
    try { onRescan(event.reason, event.path); } catch {}
    requestReconcile(event.path, event.reason === 'directory');
    // Refresh the stream without granting a new destination to an alias.
    if (event.reason === 'root_changed') later('configure', FSEVENTS_CONFIG_RETRY_MS, () => { void configure(); });
  }

  function useChokidar(reason) {
    if (mode !== 'native') return;
    mode = 'chokidar';
    watcher.add = original.add;
    // Requalification can retire native-only paths before chokidar has
    // received them. Keep those removals local to the recovery snapshot.
    let handedOff = false;
    watcher.unwatch = paths => {
      retirePaths(paths);
      return handedOff ? original.unwatch.call(watcher, paths) : watcher;
    };
    void Promise.resolve(stream?.close()).catch(() => {});
    log(/^[a-z][a-z0-9_]{0,63}$/.test(String(reason)) ? reason : 'fsevents_failed');
    flush();
    // chokidar reports nothing it finds while it starts, so saves made since the
    // stream was lost are looked up once it is watching.
    watcher.once('ready', () => requestReconcile(null));
    try { onFallback(); } catch {}
    if (mode !== 'chokidar') return;
    handedOff = true;
    watcher.add([...roots, ...exactPaths.keys()]);
  }

  watcher.add = (paths) => {
    for (const filePath of [paths].flat()) if (!exactPaths.has(filePath)) exactPaths.set(filePath, {});
    void configure();
    return watcher;
  };
  function retirePaths(paths) {
    for (const filePath of [paths].flat()) {
      exactPaths.delete(filePath);
      pending.delete(filePath);
      known.delete(filePath);
    }
  }
  watcher.unwatch = (paths) => {
    retirePaths(paths);
    void configure();
    return watcher;
  };
  watcher.close = () => {
    mode = 'closed';
    cancelRead?.();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    pending.clear();
    void Promise.resolve(stream?.close()).catch(() => {});
    return original.close.call(watcher);
  };
  void configure();
  return { mode: () => mode };
}

const defaultClient = new NativeHelperClient();
const watcherClient = new NativeHelperClient();
const packageClient = new NativeHelperClient();
const fseventsClient = new FsEventsClient();

module.exports = {
  AVAILABILITY_CACHE_MS,
  CRASH_LOOP_EXIT_LIMIT,
  DEFAULT_BINARY_PATH,
  DEV_BINARY_PATH,
  FSEVENTS_RECONCILE_LIMITS,
  FsEventsClient,
  MAX_FSEVENTS_LINE_BYTES,
  MAX_STDOUT_LINE_BYTES,
  MAX_STDOUT_LINE_CHARS,
  NativeHelperClient,
  attachFsEventsStream,
  fseventsClient,
  isExecutableRegularFile,
  nativeHelper: defaultClient,
  packageNativeHelper: packageClient,
  parseFsEventsMessage,
  resolveNativeHelperBinaryPath,
  TERMINATE_GRACE_MS,
  terminateChild,
  watcherNativeHelper: watcherClient,
};
