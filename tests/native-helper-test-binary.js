'use strict';

// Test-only helper (not a test file: ci-shard-plan only collects tests/*.test.{js,cjs}).
//
// CI never runs scripts/build-native-helper.sh, so native/bin/crate-helper is
// absent on the macOS runner and every `{ skip: !hasNativeBinary }` Swift test
// used to be skipped silently. Calling ensureNativeHelperTestBinary() FIRST in a
// test file (before anything that loads parsers/native-helper) compiles the committed Swift sources
// with the exact release recipe (compileNativeHelper from
// scripts/verify-macos-release-app.js) into a private temp directory and points
// CRATE_NATIVE_HELPER_PATH at it, so those tests run for real.
//
// Compilation happens synchronously at load time rather than in a before()
// hook: the suites decide `skip` while registering tests, which is before any
// hook runs. The temp directory is removed by a top-level after() hook, with a
// process 'exit' fallback.
//
// On a GitHub runner the test files of one job share one build: the first file
// to need it compiles, the others wait for that result (shareOneBuild). The
// build lives in RUNNER_TEMP, which belongs to that job alone and is emptied
// with it. Everywhere else, and whenever sharing does not work out, each file
// compiles its own copy.
//
// It does nothing (and changes nothing) when:
//   - not macOS arm64, or /usr/bin/swiftc is missing;
//   - CRATE_DISABLE_NATIVE_HELPER=1;
//   - native/bin/crate-helper already exists (a developer build wins);
//   - CRATE_NATIVE_HELPER_PATH already names an executable file.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

const ROOT = path.join(__dirname, '..');
const DEV_BINARY_PATH = path.join(ROOT, 'native', 'bin', 'crate-helper');
const SHARED_BUILD_WAIT_MS = 4 * 60 * 1000;
const SHARED_BUILD_POLL_MS = 100;

function isExecutableRegularFile(candidatePath) {
  if (typeof candidatePath !== 'string' || !path.isAbsolute(candidatePath)) return false;
  try {
    const stat = fs.lstatSync(candidatePath);
    return stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function readCommittedNativeHelperSources(sourceDirectory, sourceFiles) {
  return Object.fromEntries(sourceFiles.map(name => [name, fs.readFileSync(path.join(sourceDirectory, name))]));
}

// Pure decision, exported for tests: why (or why not) this process compiles.
function planNativeHelperTestBinary({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  devBinaryPath = DEV_BINARY_PATH,
  swiftcPath = '/usr/bin/swiftc',
  lipoPath = '/usr/bin/lipo',
  isExecutable = isExecutableRegularFile,
  exists = fs.existsSync,
} = {}) {
  if (platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) {
    return { action: 'none', reason: 'requires macOS arm64 or x64' };
  }
  if (env.CRATE_DISABLE_NATIVE_HELPER === '1') return { action: 'none', reason: 'native helper disabled' };
  if (isExecutable(devBinaryPath)) return { action: 'use-dev-binary', binaryPath: devBinaryPath };
  if (isExecutable(env.CRATE_NATIVE_HELPER_PATH)) {
    return { action: 'use-env-binary', binaryPath: env.CRATE_NATIVE_HELPER_PATH };
  }
  if (!exists(swiftcPath) || !exists(lipoPath)) {
    return { action: 'none', reason: 'requires /usr/bin/swiftc and /usr/bin/lipo' };
  }
  return { action: 'compile' };
}

function compileIntoPrivateTempDir({ compile, sources }) {
  const bytes = compile(sources);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-native-helper-test-')));
  fs.chmodSync(directory, 0o700);
  const binaryPath = path.join(directory, 'crate-helper');
  fs.writeFileSync(binaryPath, bytes, { flag: 'wx', mode: 0o755 });
  fs.chmodSync(binaryPath, 0o755);
  return { directory, binaryPath };
}

function sharedBuildRoot(env = process.env) {
  return env.GITHUB_ACTIONS === 'true' && path.isAbsolute(env.RUNNER_TEMP || '') ? env.RUNNER_TEMP : null;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// One build for every process of the job that asks for the same sources. Creating
// the directory decides who compiles; the finished build is renamed into place,
// so another process sees a whole file or none. Returns null when there is no
// shared build to use (the compile failed, its process died, or it takes too
// long); the caller then compiles its own copy.
function shareOneBuild({ root, compile, sources, waitMs = SHARED_BUILD_WAIT_MS }) {
  const digest = crypto.createHash('sha256');
  for (const name of Object.keys(sources).sort()) digest.update(`${name}\0${sources[name].length}\0`).update(sources[name]);
  const directory = path.join(root, `crate-native-helper-test-${digest.digest('hex')}`);
  const binaryPath = path.join(directory, 'crate-helper');
  const ownerPath = path.join(directory, 'owner');
  const failedPath = path.join(directory, 'failed');
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') return null;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (isExecutableRegularFile(binaryPath)) return { directory, binaryPath };
      if (fs.existsSync(failedPath)) return null;
      const owner = Number(fs.existsSync(ownerPath) && fs.readFileSync(ownerPath, 'utf8'));
      if (owner > 0 && !processIsAlive(owner)) return isExecutableRegularFile(binaryPath) ? { directory, binaryPath } : null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SHARED_BUILD_POLL_MS);
    }
    return null;
  }
  fs.writeFileSync(ownerPath, String(process.pid), { flag: 'wx', mode: 0o600 });
  const bytes = compile(sources);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    fs.writeFileSync(failedPath, '', { mode: 0o600 });
    return null;
  }
  const partialPath = path.join(directory, 'partial');
  fs.writeFileSync(partialPath, bytes, { flag: 'wx', mode: 0o755 });
  fs.chmodSync(partialPath, 0o755);
  fs.renameSync(partialPath, binaryPath);
  return { directory, binaryPath };
}

function provideNativeHelperTestBinary() {
  const plan = planNativeHelperTestBinary();
  if (plan.action !== 'compile') return { ...plan, compiled: false, directory: null };
  const {
    NATIVE_HELPER_SOURCE_DIR,
    NATIVE_HELPER_SOURCE_FILES,
    compileNativeHelper,
  } = require('../scripts/verify-macos-release-app');
  const sources = readCommittedNativeHelperSources(
    path.join(ROOT, ...NATIVE_HELPER_SOURCE_DIR.split('/')),
    NATIVE_HELPER_SOURCE_FILES
  );
  const root = sharedBuildRoot();
  const shared = root && shareOneBuild({ root, compile: compileNativeHelper, sources });
  if (shared) {
    process.env.CRATE_NATIVE_HELPER_PATH = shared.binaryPath;
    return { action: 'shared', compiled: false, ...shared };
  }
  const built = compileIntoPrivateTempDir({ compile: compileNativeHelper, sources });
  if (!built) return { action: 'none', reason: 'swiftc compile failed', compiled: false, directory: null };
  process.env.CRATE_NATIVE_HELPER_PATH = built.binaryPath;
  return { action: 'compiled', compiled: true, ...built };
}

let provided = null;
let cleanedUp = false;

function cleanupNativeHelperTestBinary() {
  if (cleanedUp || !provided || !provided.compiled) return;
  cleanedUp = true;
  if (process.env.CRATE_NATIVE_HELPER_PATH === provided.binaryPath) delete process.env.CRATE_NATIVE_HELPER_PATH;
  try { fs.rmSync(provided.directory, { recursive: true, force: true }); } catch (_) {}
}

// Call once, at the top level of a Swift-backed suite, before anything loads
// parsers/native-helper. Idempotent within a process.
function ensureNativeHelperTestBinary() {
  if (provided) return provided;
  provided = provideNativeHelperTestBinary();
  if (provided.compiled) {
    after(cleanupNativeHelperTestBinary);
    process.once('exit', cleanupNativeHelperTestBinary);
  }
  return provided;
}

module.exports = {
  DEV_BINARY_PATH,
  cleanupNativeHelperTestBinary,
  compileIntoPrivateTempDir,
  ensureNativeHelperTestBinary,
  isExecutableRegularFile,
  planNativeHelperTestBinary,
  shareOneBuild,
  sharedBuildRoot,
};
