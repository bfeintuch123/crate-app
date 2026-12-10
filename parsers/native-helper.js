'use strict';

// Persistent NDJSON-over-stdio client for Crate's native Apple Silicon Swift helper
// (`native/bin/crate-helper`). Falls back transparently when the native binary is
// not present or disabled via `CRATE_DISABLE_NATIVE_HELPER=1`.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEV_BINARY_PATH = path.resolve(__dirname, '..', 'native', 'bin', 'crate-helper');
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

  call(op, payload = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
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

  parsePsd(filePath, { includeDigest = false, maxFileBytes = null, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    const payload = { filePath, includeDigest };
    if (maxFileBytes !== null && maxFileBytes !== undefined) {
      payload.maxFileBytes = maxFileBytes;
    }
    return this.call('parse_psd', payload, timeoutMs);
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

  runningApps(keywords = [], timeoutMs = 3000, { caseSensitive = false } = {}) {
    return this.call('running_apps', { keywords, caseSensitive: Boolean(caseSensitive) }, timeoutMs);
  }

  // `allowedPrefixes` and `excludedSubstrings` are optional Swift-side filters.
  // Only pass a non-empty `allowedPrefixes` when the caller has no consumer that
  // needs paths outside those prefixes (see main.js pollLsofForProjectCore).
  openFiles(pids = [], extensions = [], timeoutMs = 5000, { allowedPrefixes = [], excludedSubstrings = [] } = {}) {
    const payload = { pids, extensions };
    if (Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0) payload.allowedPrefixes = allowedPrefixes;
    if (Array.isArray(excludedSubstrings) && excludedSubstrings.length > 0) payload.excludedSubstrings = excludedSubstrings;
    return this.call('open_files', payload, timeoutMs);
  }

  readLastUsedXattrs(paths = [], timeoutMs = 2000) {
    return this.call('read_last_used_xattr', { paths }, timeoutMs);
  }

  mdItemAttrs(paths = [], attributes = [], timeoutMs = 2000) {
    return this.call('md_item_attrs', { paths, attributes }, timeoutMs);
  }

  async shutdown() {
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

const defaultClient = new NativeHelperClient();
const watcherClient = new NativeHelperClient();
const packageClient = new NativeHelperClient();

module.exports = {
  AVAILABILITY_CACHE_MS,
  CRASH_LOOP_EXIT_LIMIT,
  DEFAULT_BINARY_PATH,
  DEV_BINARY_PATH,
  MAX_STDOUT_LINE_BYTES,
  MAX_STDOUT_LINE_CHARS,
  NativeHelperClient,
  isExecutableRegularFile,
  nativeHelper: defaultClient,
  packageNativeHelper: packageClient,
  resolveNativeHelperBinaryPath,
  TERMINATE_GRACE_MS,
  terminateChild,
  watcherNativeHelper: watcherClient,
};
