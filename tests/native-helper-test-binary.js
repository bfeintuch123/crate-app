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
// It does nothing (and changes nothing) when:
//   - not macOS arm64, or /usr/bin/swiftc is missing;
//   - CRATE_DISABLE_NATIVE_HELPER=1;
//   - native/bin/crate-helper already exists (a developer build wins);
//   - CRATE_NATIVE_HELPER_PATH already names an executable file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

const ROOT = path.join(__dirname, '..');
const DEV_BINARY_PATH = path.join(ROOT, 'native', 'bin', 'crate-helper');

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
};
