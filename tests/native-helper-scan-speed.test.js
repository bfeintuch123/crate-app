'use strict';

// PR 2 (Scan Speed & Reliability): native helper concurrency and lifecycle,
// WatchOps fault isolation, native Spotlight attributes, native process
// snapshot routing, and iCloud Drive / external-drive / bundle-ID fixes.
//
// Everything here uses synthetic paths and injected helper clients, so it runs
// on any platform. The real-binary checks live in
// phase3-native-swift-helper.test.js (now compiled on macOS CI through
// tests/native-helper-test-binary.js).

const assert = require('./bounded-assert');
const { spawn } = require('node:child_process');
const builtinCp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const bridge = require('../parsers/native-watcher-bridge');
const {
  NativeHelperClient,
  CRASH_LOOP_EXIT_LIMIT,
  terminateChild,
} = require('../parsers/native-helper');
const testBinary = require('./native-helper-test-binary');
const {
  NATIVE_HELPER_SOURCE_FILES,
  NATIVE_HELPER_SWIFTC_ARGS,
  NATIVE_HELPER_SWIFTC_TARGETS,
} = require('../scripts/verify-macos-release-app');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const SWIFT_DIR = path.join(ROOT, 'native', 'crate-helper');
const MAIN_SWIFT = fs.readFileSync(path.join(SWIFT_DIR, 'main.swift'), 'utf8');
const WATCH_OPS_SWIFT = fs.readFileSync(path.join(SWIFT_DIR, 'WatchOps.swift'), 'utf8');
const FSEVENTS_OPS_SWIFT = fs.readFileSync(path.join(SWIFT_DIR, 'FsEventsOps.swift'), 'utf8');

function extractTopLevelFunction(name) {
  for (const prefix of [`\nasync function ${name}(`, `\nfunction ${name}(`]) {
    const start = MAIN_SOURCE.indexOf(prefix);
    if (start === -1) continue;
    const end = MAIN_SOURCE.indexOf('\n}\n', start);
    if (end !== -1) return MAIN_SOURCE.slice(start + 1, end + 2);
  }
  throw new Error(`Could not extract function ${name} from main.js`);
}

function extractTopLevelConst(name, terminator) {
  const start = MAIN_SOURCE.indexOf(`\nconst ${name} = `);
  if (start === -1) throw new Error(`Could not extract const ${name} from main.js`);
  const end = MAIN_SOURCE.indexOf(terminator, start);
  if (end === -1) throw new Error(`Could not find the end of const ${name}`);
  return MAIN_SOURCE.slice(start + 1, end + terminator.length);
}

// The real extension sets, process identities and path helpers from main.js.
function realWatcherDefinitions() {
  return [
    extractTopLevelConst('SCAN_ON_OPEN_EXTENSIONS', ']);'),
    extractTopLevelConst('DESIGN_FILE_EXTENSIONS', ']);'),
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    extractTopLevelConst('LOCAL_ADOBE_CONTINUATION_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_IMAGE_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_SKIP_APPS', '];'),
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('PRESENTATION_PROCESS_APP_FAMILIES', ']);'),
    extractTopLevelConst('getNativeOpenFileExtensions', '])];'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
    extractTopLevelFunction('isAllowedLsofPathForApp'),
  ].join('\n');
}

const HOME = '/Users/synthetic-designer';
const PS_CMD = '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app/Contents/MacOS/Adobe Photoshop 2026';
const AI_CMD = '/Applications/Adobe Illustrator 2026/Adobe Illustrator.app/Contents/MacOS/Adobe Illustrator';

function lsofBlock(pid, paths) {
  return [`p${pid}`, ...paths.flatMap((filePath, index) => [`f${index + 10}`, 'tREG', `n${filePath}`])].join('\n');
}

// Builds a VM context around the real pollLsofForProjectCore. `native` is an
// injected helper client (or null for "native unavailable").
function createLsofPollHarness({
  project,
  pids,
  pidToCmd,
  nativeClient = null,
  hardened = false,
  includeExecFile = true,
  hasLocators = false,
}) {
  const calls = {
    exec: [],
    execFile: [],
    staged: [],
    scanOnOpen: [],
    locatorRefresh: [],
    nativeOpenFiles: [],
    errors: [],
  };
  const shell = { exec: null, execFile: null };
  const context = {
    path,
    os: { homedir: () => HOME },
    console: { log: () => {}, warn: () => {}, error: (...args) => calls.errors.push(args.join(' ')) },
    Set, Map, Array, String, Number, Date, Promise, Error, parseInt, Object, JSON,
    lsofInProgress: new Set(),
    designAppRunningCache: new Map(),
    scannedDesignFiles: new Map(),
    designFilePids: new Map(),
    lastFileActivity: new Map(),
    inactivityNotified: new Set(),
    LIVE_CAPTURE_STATES: { OBSERVED: 'observed', PENDING: 'pending' },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add', PENDING_CANDIDATE: 'pending-candidate' },
    store: { hasWorkingSourceLocators: () => hasLocators },
    figmaProjectCacheDirPath: id => `${HOME}/.crate/figma-assets/${id}`,
    isDeferredFigmaAssetFile: () => false,
    isActiveWatchingProject: () => true,
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    getFreshActiveWatchingProject: () => project,
    getRunningDesignAppPids: cb => cb(pids, pidToCmd),
    getExactAppFamilyMarker: family => family,
    isIllustratorScopedFileAllowed: () => true,
    runScanOnOpen: async (_projectId, filePath) => { calls.scanOnOpen.push(filePath); return null; },
    refreshWorkingSourceLocators: async (_projectId, observed) => { calls.locatorRefresh.push([...observed]); },
    createIllustratorProjectFilePathSnapshot: files => ({ paths: files.map(f => f.path).filter(Boolean) }),
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    normalizeTrackedFilePath: p => (typeof p === 'string' ? p : ''),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    getKnownPackageOutputPaths: () => new Set(),
    stageLiveObservedFile: (proj, entry) => {
      calls.staged.push(entry.path);
      proj.files.push(entry);
      return { changed: true, evidenceChanged: false, decision: 'direct-add' };
    },
    recordLsofAcceptedFileProvenance: () => {},
    deduplicateFiles: files => files,
    mutateProject: (_id, fn) => fn(project),
    sendProjectFileStateToRenderer: () => {},
    finishLsofPoll: (id, onComplete) => { context.lsofInProgress.delete(id); onComplete(); },
    canUseNativeProcessWatcher: () => Boolean(nativeClient),
    canUseHardenedProcessFallback: () => hardened,
    nativeWatcherBridge: {
      pollNativeOpenFilesPartial: (validPids, timeoutMs, options) => {
        calls.nativeOpenFiles.push({ validPids: [...validPids], options });
        return bridge.pollNativeOpenFilesPartial(validPids, timeoutMs, { ...options, client: nativeClient });
      },
      getLsofReportedPids: bridge.getLsofReportedPids,
    },
    exec: (cmd, opts, cb) => {
      calls.exec.push({ cmd, opts });
      const reply = shell.exec ? shell.exec(cmd) : { stdout: '' };
      queueMicrotask(() => cb(reply.error || null, reply.stdout || ''));
    },
  };
  if (includeExecFile) {
    context.execFile = (file, args, opts, cb) => {
      calls.execFile.push({ file, args: [...args], opts });
      const reply = shell.execFile ? shell.execFile(file, args) : { stdout: '' };
      queueMicrotask(() => cb(reply.error || null, reply.stdout || ''));
    };
  }
  vm.createContext(context);
  vm.runInContext([realWatcherDefinitions(), extractTopLevelFunction('pollLsofForProjectCore')].join('\n'), context);
  const poll = projectId => new Promise(resolve => context.pollLsofForProjectCore(projectId, 1, resolve, null));
  return { context, calls, shell, poll };
}

function fakeOpenFilesClient(responder) {
  return { openFiles: async (pids, extensions, timeoutMs, options) => responder(pids, extensions, options) };
}

// ---------------------------------------------------------------------------
// Step 1: Swift tests run on macOS CI
// ---------------------------------------------------------------------------

test('Step 1: the test-binary helper compiles only on macOS arm64/x64 without a developer build, and is not itself a test file', () => {
  const never = () => false;
  assert.deepEqual(testBinary.planNativeHelperTestBinary({ platform: 'linux', arch: 'x64', env: {} }),
    { action: 'none', reason: 'requires macOS arm64 or x64' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({ platform: 'darwin', arch: 'ia32', env: {} }),
    { action: 'none', reason: 'requires macOS arm64 or x64' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({
    platform: 'darwin', arch: 'x64', env: {}, isExecutable: never, exists: () => true,
  }), { action: 'compile' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({
    platform: 'darwin', arch: 'arm64', env: { CRATE_DISABLE_NATIVE_HELPER: '1' },
  }), { action: 'none', reason: 'native helper disabled' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({
    platform: 'darwin', arch: 'arm64', env: {}, devBinaryPath: '/dev-build/crate-helper',
    isExecutable: candidate => candidate === '/dev-build/crate-helper',
  }), { action: 'use-dev-binary', binaryPath: '/dev-build/crate-helper' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({
    platform: 'darwin', arch: 'arm64', env: {}, isExecutable: never, exists: () => false,
  }), { action: 'none', reason: 'requires /usr/bin/swiftc and /usr/bin/lipo' });
  assert.deepEqual(testBinary.planNativeHelperTestBinary({
    platform: 'darwin', arch: 'arm64', env: {}, isExecutable: never, exists: () => true,
  }), { action: 'compile' });

  // ci-shard-plan collects tests/*.test.{js,cjs} only.
  assert.equal(/\.test\.c?js$/.test('native-helper-test-binary.js'), false);
  const shardPlan = fs.readFileSync(path.join(ROOT, 'scripts', 'ci-shard-plan.js'), 'utf8');
  assert.match(shardPlan, /'tests\/\*\.test\.js', 'tests\/\*\.test\.cjs'/);

  // Each Swift-backed suite loads the helper before parsers/native-helper.
  for (const name of ['phase3-native-swift-helper.test.js', 'link-extraction-parity.test.js', 'fast-engine-cross-app-regressions.test.js']) {
    const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
    const helperAt = source.indexOf("require('./native-helper-test-binary').ensureNativeHelperTestBinary();");
    assert.ok(helperAt > 0, `${name} provides the helper`);
    for (const later of ["require('../", "require('./fixtures", "require('ag-psd')"]) {
      const at = source.indexOf(later);
      assert.ok(at === -1 || helperAt < at, `${name} provides the helper before ${later}`);
    }
  }
  // No workflow edit was needed.
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'security-gate.yml'), 'utf8');
  assert.equal(workflow.includes('build-native-helper'), false);
});

test('Step 1: compiled bytes land in a private 0700 temp dir as a 0755 file; a failed compile writes nothing', t => {
  const built = testBinary.compileIntoPrivateTempDir({ compile: () => Buffer.from('synthetic-mach-o'), sources: {} });
  t.after(() => fs.rmSync(built.directory, { recursive: true, force: true }));
  assert.equal(fs.statSync(built.directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(built.binaryPath).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(built.binaryPath, 'utf8'), 'synthetic-mach-o');
  assert.equal(testBinary.compileIntoPrivateTempDir({ compile: () => null, sources: {} }), null);
  assert.equal(testBinary.compileIntoPrivateTempDir({ compile: () => Buffer.alloc(0), sources: {} }), null);
});

test('Step 1: the test files of one CI job share one compile, and none of them depends on it', async t => {
  assert.equal(testBinary.sharedBuildRoot({}), null);
  assert.equal(testBinary.sharedBuildRoot({ RUNNER_TEMP: '/runner/temp' }), null);
  assert.equal(testBinary.sharedBuildRoot({ GITHUB_ACTIONS: 'true' }), null);
  assert.equal(testBinary.sharedBuildRoot({ GITHUB_ACTIONS: 'true', RUNNER_TEMP: '/runner/temp' }), '/runner/temp');

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-shared-helper-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Four processes ask at once; each compile leaves a mark and takes a while.
  const child = `
    const fs = require('node:fs');
    const { shareOneBuild } = require(${JSON.stringify(require.resolve('./native-helper-test-binary'))});
    const built = shareOneBuild({ root: ${JSON.stringify(root)}, sources: { 'a.swift': Buffer.from('one') }, compile() {
      fs.writeFileSync(${JSON.stringify(root)} + '/compiled-' + process.pid, '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      return Buffer.from('synthetic-mach-o');
    } });
    process.stdout.write(built.binaryPath + '\\n' + fs.readFileSync(built.binaryPath, 'utf8'));`;
  const outputs = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    builtinCp.execFile(process.execPath, ['-e', child], { timeout: 30000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  })));
  assert.equal(new Set(outputs).size, 1);
  assert.match(outputs[0], /synthetic-mach-o$/);
  assert.equal(fs.readdirSync(root).filter(name => name.startsWith('compiled-')).length, 1);
  const binaryPath = outputs[0].split('\n')[0];
  assert.equal(fs.statSync(path.dirname(binaryPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(binaryPath).mode & 0o777, 0o755);

  // Other sources are another build.
  const other = { 'a.swift': Buffer.from('two') };
  assert.notEqual(testBinary.shareOneBuild({ root, sources: other, compile: () => Buffer.from('x') }).binaryPath, binaryPath);

  // A failed compile, a compiler that died and one that hangs: each caller is
  // told to compile for itself, without waiting when there is nothing to wait for.
  const never = () => assert.fail('must not compile in the shared directory twice');
  const failing = { 'a.swift': Buffer.from('fails') };
  assert.equal(testBinary.shareOneBuild({ root, sources: failing, compile: () => null }), null);
  assert.equal(testBinary.shareOneBuild({ root, sources: failing, compile: never }), null);
  const abandoned = { 'a.swift': Buffer.from('abandoned') };
  assert.throws(() => testBinary.shareOneBuild({ root, sources: abandoned, compile() { throw new Error('died'); } }), /died/);
  assert.equal(testBinary.shareOneBuild({ root, sources: abandoned, compile: never, waitMs: 250 }), null);
  const [directory] = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() &&
    fs.readdirSync(path.join(root, entry.name)).join() === 'owner').map(entry => path.join(root, entry.name));
  const gone = await new Promise(resolve => {
    const ended = builtinCp.execFile(process.execPath, ['-e', '']);
    ended.once('exit', () => resolve(ended.pid));
  });
  fs.writeFileSync(path.join(directory, 'owner'), String(gone));
  const startedAt = Date.now();
  assert.equal(testBinary.shareOneBuild({ root, sources: abandoned, compile: never }), null);
  assert.ok(Date.now() - startedAt < 10000);
});

// ---------------------------------------------------------------------------
// Step 2: bounded concurrency in Swift, lifecycle resilience in JS
// ---------------------------------------------------------------------------

test('Step 2: main.swift bounds read-only concurrency at 4, serializes heavy parses and mutations, locks stdout, drains on EOF', () => {
  assert.match(MAIN_SWIFT, /static let maxConcurrentReadOnlyOps = 4\n/);
  assert.match(MAIN_SWIFT, /DispatchSemaphore\(value: maxConcurrentReadOnlyOps\)/);
  assert.match(MAIN_SWIFT, /static let inFlight = DispatchGroup\(\)/);
  assert.match(MAIN_SWIFT, /attributes: \.concurrent/);
  assert.match(MAIN_SWIFT, /static let stdoutLock = NSLock\(\)/);
  const readOnly = MAIN_SWIFT.slice(MAIN_SWIFT.indexOf('static let concurrentReadOnlyOps'), MAIN_SWIFT.indexOf('static let heavyParseOps'));
  for (const op of ['ping', 'running_apps', 'open_files', 'read_last_used_xattr', 'md_item_attrs', 'sha256_file']) {
    assert.ok(readOnly.includes(`"${op}"`), `${op} is concurrent`);
  }
  assert.equal(readOnly.includes('clone_verified_file'), false, 'the mutating clone never runs concurrently');
  assert.equal(readOnly.includes('parse_'), false, 'whole-document parses keep the old one-at-a-time peak memory');
  assert.match(MAIN_SWIFT, /static let readOnlyQueue = DispatchQueue\(label: "crate-helper\.read-only", attributes: \.concurrent\)/);
  assert.match(MAIN_SWIFT, /static let heavyParseQueue = DispatchQueue\(label: "crate-helper\.heavy-parse"\)/);
  // Shutdown and stdin EOF both drain in-flight work before exit(0).
  assert.match(MAIN_SWIFT, /if op == "shutdown" \{\n\s+inFlight\.wait\(\)\n\s+writeResponse\(\["id": reqId, "ok": true\]\)\n\s+exit\(0\)/);
  assert.match(MAIN_SWIFT, /\/\/ stdin EOF[^\n]*\n\s+inFlight\.wait\(\)\n\s+exit\(0\)\n/);
  assert.match(MAIN_SWIFT, /stdoutLock\.lock\(\)\n\s+fputs\(line, stdout\)\n\s+fflush\(stdout\)\n\s+stdoutLock\.unlock\(\)/);
});

test('Step 2 / guard: every Swift source stays free of #file, assert, precondition and fatalError (deterministic Mach-O)', () => {
  for (const name of NATIVE_HELPER_SOURCE_FILES) {
    const source = fs.readFileSync(path.join(SWIFT_DIR, name), 'utf8');
    assert.equal(/#file|#filePath|\bassert\(|\bassertionFailure\(|\bprecondition\(|\bpreconditionFailure\(|\bfatalError\(/.test(source), false, name);
  }
});

test('Step 2: terminateChild sends SIGTERM, then SIGKILL after the grace period to a child that ignores SIGTERM', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const startedAt = Date.now();
  terminateChild(child, 150);
  const { signal } = await exited;
  assert.equal(signal, 'SIGKILL');
  assert.ok(Date.now() - startedAt >= 100, 'SIGKILL waited for the grace period');
});

test('Step 2: terminateChild lets a cooperative child exit on SIGTERM without escalating', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  terminateChild(child, 5000);
  assert.equal((await exited).signal, 'SIGTERM');
});

test('Step 2: crash-loop backoff pauses the helper only after repeated unexpected exits, and expires', () => {
  const client = new NativeHelperClient('/nonexistent/crate-helper');
  const now = 1_000_000;
  for (let i = 0; i < CRASH_LOOP_EXIT_LIMIT - 1; i += 1) client._recordUnexpectedExit(now + i);
  assert.equal(client.isInCrashBackoff(now + 10), false, 'fewer exits than the limit never pause the helper');
  client._recordUnexpectedExit(now + 20);
  assert.equal(client.isInCrashBackoff(now + 21), true);
  assert.equal(client.isAvailable(), false, 'callers see the helper as unavailable and use their shell fallbacks');
  assert.equal(client.isInCrashBackoff(now + 20 + 60_001), false, 'backoff expires');
  // Exits spread beyond the window do not accumulate.
  const spread = new NativeHelperClient('/nonexistent/crate-helper');
  for (let i = 0; i < CRASH_LOOP_EXIT_LIMIT; i += 1) spread._recordUnexpectedExit(now + i * 31_000);
  assert.equal(spread.isInCrashBackoff(now + CRASH_LOOP_EXIT_LIMIT * 31_000), false);
});

test('Step 2: an unexpected helper exit counts toward backoff; a timeout kill does not', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-helper-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const crashing = path.join(dir, 'crash.sh');
  fs.writeFileSync(crashing, `#!/bin/sh\nexec "${process.execPath}" -e 'process.exit(3)'\n`, { mode: 0o755 });
  const hanging = path.join(dir, 'hang.sh');
  fs.writeFileSync(hanging, `#!/bin/sh\nexec "${process.execPath}" -e 'setInterval(() => {}, 1000)'\n`, { mode: 0o755 });

  const crashClient = new NativeHelperClient(crashing);
  crashClient.isAvailable = () => true;
  t.after(() => crashClient.shutdown());
  await assert.rejects(() => crashClient.call('ping', {}, 5000), /native_helper_/);
  assert.equal(crashClient.unexpectedExitTimes.length, 1);

  const hangClient = new NativeHelperClient(hanging);
  hangClient.isAvailable = () => true;
  t.after(() => hangClient.shutdown());
  await assert.rejects(() => hangClient.call('ping', {}, 50), /native_helper_timeout/);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(hangClient.unexpectedExitTimes.length, 0, 'a timeout we caused is not a crash');
});

test('Step 2: isAvailable caches the executable stat per path, never the disable switch', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-helper-avail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'crate-helper');
  fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
  const client = new NativeHelperClient(binary);
  const realLstat = fs.lstatSync;
  let lstatCalls = 0;
  fs.lstatSync = (...args) => { lstatCalls += 1; return realLstat(...args); };
  try {
    assert.equal(client._isBinaryExecutable(binary), true);
    assert.equal(client._isBinaryExecutable(binary), true);
    assert.equal(lstatCalls, 1, 'one lstat per cache window');
    client.availabilityCache.checkedAt -= 10_000;
    assert.equal(client._isBinaryExecutable(binary), true);
    assert.equal(lstatCalls, 2, 'stale entries are re-checked');
  } finally {
    fs.lstatSync = realLstat;
  }
  const previous = process.env.CRATE_DISABLE_NATIVE_HELPER;
  process.env.CRATE_DISABLE_NATIVE_HELPER = '1';
  try {
    assert.equal(client.isAvailable(), false);
  } finally {
    if (previous === undefined) delete process.env.CRATE_DISABLE_NATIVE_HELPER;
    else process.env.CRATE_DISABLE_NATIVE_HELPER = previous;
  }
});

test('Step 2/3/4: client payloads stay backward compatible and only add optional filters', async () => {
  const client = new NativeHelperClient('/nonexistent/crate-helper');
  const sent = [];
  client.call = async (op, payload, timeoutMs) => { sent.push({ op, payload, timeoutMs }); return {}; };
  await client.openFiles([1], ['.psd'], 5000);
  await client.openFiles([1], [], 5000, { allowedPrefixes: ['/Users/x/'], excludedSubstrings: ['/.'] });
  await client.mdItemAttrs(['/Users/x/a.psd'], ['kMDItemLastUsedDate'], 2000);
  assert.deepEqual(sent, [
    { op: 'open_files', payload: { pids: [1], extensions: ['.psd'] }, timeoutMs: 5000 },
    { op: 'open_files', payload: { pids: [1], extensions: [], allowedPrefixes: ['/Users/x/'], excludedSubstrings: ['/.'] }, timeoutMs: 5000 },
    { op: 'md_item_attrs', payload: { paths: ['/Users/x/a.psd'], attributes: ['kMDItemLastUsedDate'] }, timeoutMs: 2000 },
  ]);
});

// ---------------------------------------------------------------------------
// Step 3: WatchOps fault isolation and pushed-down filtering
// ---------------------------------------------------------------------------

test('Step 3: WatchOps skips unnameable PIDs, keeps complete/failedPids, adds pidErrors and Swift-side filters', () => {
  assert.match(WATCH_OPS_SWIFT, /return err == ESRCH \|\| err == EPERM \|\| err == EACCES \|\| err == EINVAL \|\| err == ENOENT/);
  assert.match(WATCH_OPS_SWIFT, /if isSkippablePidPathErrno\(err\) \{ continue \}\n\s+throw HelperError\("proc_pidpath_failed"\)/);
  assert.match(WATCH_OPS_SWIFT, /"complete": failedPids\.isEmpty,\n\s+"failedPids": failedPids,\n\s+"pidErrors": pidErrors,/);
  assert.match(WATCH_OPS_SWIFT, /pidErrors\[String\(pid\)\] = "vm_limit"/);
  assert.match(WATCH_OPS_SWIFT, /return err == ESRCH \? "esrch" : "eperm"/);
  assert.match(WATCH_OPS_SWIFT, /if !allowedPrefixes\.isEmpty && !allowedPrefixes\.contains\(where: \{ filePath\.hasPrefix\(\$0\) \}\) \{ return \}/);
  assert.match(WATCH_OPS_SWIFT, /if excludedSubstrings\.contains\(where: \{ filePath\.contains\(\$0\) \}\) \{ return \}/);
  // No NSWorkspace / RunLoop dependency: pure libproc.
  assert.equal(/NSWorkspace|RunLoop/.test(WATCH_OPS_SWIFT.replace(/\/\/[^\n]*/g, '')), false);
});

test('Step 3: pollNativeOpenFilesPartial keeps healthy PIDs, retries only unreadable ones, and reports exited ones as gone', async () => {
  const client = fakeOpenFilesClient(() => ({
    files: [
      { pid: 101, path: '/Users/x/Desktop/poster.psd' },
      { pid: 202, path: '/Users/x/Desktop/partial.ai' },
    ],
    complete: false,
    failedPids: [202, 303, 404],
    pidErrors: { 202: 'eperm', 303: 'esrch', 404: 'vm_limit' },
  }));
  const partial = await bridge.pollNativeOpenFilesPartial([101, 202, 303, 404, 505], 1000, { client });
  assert.deepEqual(partial.healthyPids, [101, 505]);
  assert.deepEqual(partial.gonePids, [303]);
  assert.deepEqual(partial.retryPids, [202, 404]);
  assert.equal(partial.lsofText, 'p101\ntREG\nn/Users/x/Desktop/poster.psd\np505',
    'a failed PID contributes no files and no header, so none of its files look open or closed');

  // Older helpers without pidErrors: every failed PID is retried (never assumed gone).
  const legacy = await bridge.pollNativeOpenFilesPartial([1, 2], 1000, {
    client: fakeOpenFilesClient(() => ({ files: [], complete: false, failedPids: [2] })),
  });
  assert.deepEqual(legacy.retryPids, [2]);
  assert.deepEqual(legacy.gonePids, []);

  // Untrustworthy answers fall back to lsof for every PID.
  for (const response of [
    null,
    { files: 'x', complete: true, failedPids: [] },
    { files: [], complete: true, failedPids: [2] },
    { files: [], complete: false, failedPids: [] },
    { files: [], complete: false, failedPids: [999] },
  ]) {
    assert.equal(await bridge.pollNativeOpenFilesPartial([1, 2], 1000, { client: fakeOpenFilesClient(() => response) }), null);
  }
  // The strict adapter used by pre-package scans is unchanged: any failure is null.
  assert.equal(await bridge.pollNativeOpenFilesAsLsofF([1, 2], 1000, {
    client: fakeOpenFilesClient(() => ({ files: [], complete: false, failedPids: [2], pidErrors: { 2: 'esrch' } })),
  }), null);
});

test('No missed assets: a PID that cannot be read never triggers a false scan-on-close; a PID that exits still does', async () => {
  const projectId = 'p-partial';
  const psd = `${HOME}/Desktop/Campaign/Hero.psd`;
  const ai = `${HOME}/Desktop/Campaign/Logo.ai`;
  const project = { id: projectId, status: 'watching', files: [{ path: `${HOME}/Desktop/Campaign/brief.pdf`, source: 'scan-on-save' }], pendingFiles: [] };
  let tick = 0;
  const client = fakeOpenFilesClient(() => {
    tick += 1;
    if (tick === 1) {
      return { files: [{ pid: 101, path: psd }, { pid: 202, path: ai }], complete: true, failedPids: [], pidErrors: {} };
    }
    if (tick === 2) {
      // Photoshop closed Hero.psd; Illustrator's inventory is unreadable this tick.
      return { files: [], complete: false, failedPids: [202], pidErrors: { 202: 'eperm' } };
    }
    // Illustrator quit.
    return { files: [], complete: false, failedPids: [202], pidErrors: { 202: 'esrch' } };
  });
  const harness = createLsofPollHarness({
    project,
    pids: [101, 202],
    pidToCmd: new Map([[101, PS_CMD], [202, AI_CMD]]),
    nativeClient: client,
    hardened: true,
  });
  harness.shell.execFile = () => ({ error: new Error('lsof failed'), stdout: '' }); // lsof cannot read 202 either

  await harness.poll(projectId);
  assert.deepEqual(harness.calls.scanOnOpen.sort(), [ai, psd].sort(), 'first sight scans both open documents');
  harness.calls.scanOnOpen.length = 0;

  await harness.poll(projectId);
  assert.deepEqual(harness.calls.execFile.map(call => call.args), [['-n', '-P', '-b', '-F', 'ptn', '-p', '202']],
    'only the unreadable PID is re-read with lsof');
  assert.deepEqual(harness.calls.scanOnOpen, [psd], 'the genuinely closed PSD is scanned on close');
  const pidState = harness.context.designFilePids.get(projectId);
  assert.deepEqual([...pidState.get(ai)], [202], 'the unreadable PID keeps its previous open-file state');
  harness.calls.scanOnOpen.length = 0;

  await harness.poll(projectId);
  assert.deepEqual(harness.calls.scanOnOpen, [ai], 'once Illustrator has really exited, its file is scanned on close');
  assert.deepEqual(harness.calls.errors, []);
});

test('No missed assets: an unreadable PID that lsof can read keeps capturing its files; healthy PIDs stay native', async () => {
  const projectId = 'p-retry';
  const png = `${HOME}/Desktop/Campaign/links/texture.png`;
  const project = { id: projectId, status: 'watching', files: [{ path: `${HOME}/Desktop/Campaign/main.psd`, source: 'scan-on-save' }], pendingFiles: [] };
  const harness = createLsofPollHarness({
    project,
    pids: [101, 202],
    pidToCmd: new Map([[101, PS_CMD], [202, AI_CMD]]),
    nativeClient: fakeOpenFilesClient(() => ({ files: [], complete: false, failedPids: [202], pidErrors: { 202: 'vm_limit' } })),
    hardened: true,
  });
  harness.shell.execFile = (_file, args) => ({ stdout: `${lsofBlock(Number(args[args.length - 1]), [png])}\n` });
  await harness.poll(projectId);
  assert.equal(harness.calls.exec.length, 0);
  assert.deepEqual(harness.calls.execFile.map(call => call.args[call.args.length - 1]), ['202']);
  assert.equal(harness.calls.execFile[0].opts.maxBuffer, 16 << 20);
  assert.deepEqual(harness.calls.staged, [png]);
});

test('No missed assets: a moved working source with locators is still observed; no path-prefix filter is pushed into Swift', async () => {
  const projectId = 'p-locators';
  const moved = '/Users/Shared/Moved Campaign/Campaign.psd';
  const project = { id: projectId, status: 'watching', files: [{ path: `${HOME}/Documents/Campaign/old.psd`, source: 'scan-on-save' }], pendingFiles: [] };
  const harness = createLsofPollHarness({
    project,
    pids: [101],
    pidToCmd: new Map([[101, PS_CMD]]),
    hasLocators: true,
    nativeClient: fakeOpenFilesClient((_pids, extensions, options) => ({
      files: [{ pid: 101, path: moved }].filter(entry => extensions.includes(path.extname(entry.path).toLowerCase())
        && (!options.allowedPrefixes || options.allowedPrefixes.length === 0 || options.allowedPrefixes.some(prefix => entry.path.startsWith(prefix)))),
      complete: true,
      failedPids: [],
      pidErrors: {},
    })),
  });
  await harness.poll(projectId);
  const { options } = harness.calls.nativeOpenFiles[0];
  assert.deepEqual(Object.keys(options), ['extensions'], 'only an extension filter is pushed down for the live poll');
  for (const ext of ['.psd', '.ai', '.indd', '.fig', '.png', '.pdf', '.svg', '.key', '.prproj', '.aep', '.aet', '.psb', '.eps']) {
    assert.ok(options.extensions.includes(ext), `${ext} survives the Swift filter`);
  }
  assert.deepEqual(harness.calls.locatorRefresh, [[moved]], 'the locator refresh sees the moved source outside the home folder');
  assert.deepEqual(harness.calls.scanOnOpen, [moved], 'scan-on-open still covers documents outside the home folder');
});

// ---------------------------------------------------------------------------
// Step 4: native Spotlight attributes
// ---------------------------------------------------------------------------

test('Step 4: readNativeMdItemAttrs maps dates and strings, nulls everything else, and rejects malformed answers', async () => {
  const client = {
    mdItemAttrs: async (paths, attributes) => ({
      items: {
        '/Users/x/a.psd': { kMDItemLastUsedDate: 1760000000500, kMDItemCreatorApplicationIdentifier: 'com.adobe.Photoshop' },
        '/Users/x/b.png': { kMDItemLastUsedDate: null, kMDItemCreatorApplicationIdentifier: { odd: true } },
      },
      errors: { '/Users/x/b.png': 'md_item_unavailable' },
      echo: { paths, attributes },
    }),
  };
  const values = await bridge.readNativeMdItemAttrs(['/Users/x/a.psd', '/Users/x/b.png'],
    ['kMDItemLastUsedDate', 'kMDItemCreatorApplicationIdentifier'], 1000, { client });
  assert.deepEqual(values.get('/Users/x/a.psd'), { kMDItemLastUsedDate: 1760000000500, kMDItemCreatorApplicationIdentifier: 'com.adobe.Photoshop' });
  assert.deepEqual(values.get('/Users/x/b.png'), { kMDItemLastUsedDate: null, kMDItemCreatorApplicationIdentifier: null });
  await assert.rejects(() => bridge.readNativeMdItemAttrs(['/Users/x/missing.psd'], ['kMDItemLastUsedDate'], 1000, {
    client: { mdItemAttrs: async () => ({ items: {} }) },
  }), /incomplete native md item result/);
  assert.match(WATCH_OPS_SWIFT, /static let mdItemAllowedAttributes: Set<String> = \[\n\s+"kMDItemLastUsedDate",\n\s+"kMDItemCreatorApplicationIdentifier",\n\s+\]/);
  assert.match(WATCH_OPS_SWIFT, /MDItemCreate\(kCFAllocatorDefault, filePath as CFString\)/);
});

test('Step 4: getMdlsLastUsedMs uses the native op first and falls back to the exact mdls command', async () => {
  const run = async ({ native, nativeImpl }) => {
    const spawns = [];
    const context = {
      Date, Number,
      canUseNativeProcessWatcher: () => native,
      nativeWatcherBridge: { readNativeMdItemAttrs: nativeImpl },
      execFileAsync: async (file, args) => { spawns.push([file, ...args]); return { stdout: '2025-01-02 03:04:05 +0000\n' }; },
    };
    vm.createContext(context);
    vm.runInContext(extractTopLevelFunction('getMdlsLastUsedMs'), context);
    return { value: await context.getMdlsLastUsedMs('/Users/x/a.psd'), spawns };
  };
  const mdls = ['/usr/bin/mdls', '-name', 'kMDItemLastUsedDate', '-raw', '/Users/x/a.psd'];
  const nativeHit = await run({ native: true, nativeImpl: async paths => new Map([[paths[0], { kMDItemLastUsedDate: 1760000000500 }]]) });
  assert.deepEqual(nativeHit, { value: 1760000000500, spawns: [] });
  const nativeNull = await run({ native: true, nativeImpl: async paths => new Map([[paths[0], { kMDItemLastUsedDate: null }]]) });
  assert.deepEqual(nativeNull, { value: null, spawns: [] }, 'a missing attribute is (null), same as mdls');
  const nativeFails = await run({ native: true, nativeImpl: async () => { throw new Error('native_helper_timeout'); } });
  assert.deepEqual(nativeFails.spawns, [mdls]);
  assert.equal(nativeFails.value, Date.parse('2025-01-02T03:04:05Z'));
  const legacy = await run({ native: false, nativeImpl: async () => { throw new Error('must not run'); } });
  assert.deepEqual(legacy.spawns, [mdls]);
});

test('Step 4 / token lock: build script and release verifier add CoreServices in lockstep, with no OSAKit', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'build-native-helper.sh'), 'utf8');
  const invocation = script.match(/\/usr\/bin\/swiftc \\\n([\s\S]*?)\n\s*-o "\$slice_out"\n/u);
  assert.ok(invocation, 'expected swiftc invocation in build-native-helper.sh');
  const tokens = invocation[1].replace(/\s*\\$/u, '').split(/\\\n/u).flatMap(line => line.trim().split(/\s+/u)).filter(Boolean);
  const firstSource = tokens.findIndex(token => token.startsWith('"$SRC_DIR/'));
  const expectedPrefix = [
    ...NATIVE_HELPER_SWIFTC_ARGS.slice(0, 3),
    '-target',
    '"$target"',
    ...NATIVE_HELPER_SWIFTC_ARGS.slice(3),
  ];
  assert.deepEqual(tokens.slice(0, firstSource), expectedPrefix);
  for (const target of NATIVE_HELPER_SWIFTC_TARGETS) {
    assert.equal(script.includes(`compile_slice "${target}"`), true, `missing ${target}`);
  }
  assert.deepEqual(NATIVE_HELPER_SWIFTC_ARGS.slice(-2), ['-framework', 'CoreServices']);
  assert.equal(NATIVE_HELPER_SWIFTC_ARGS.includes('OSAKit'), false);
  assert.equal(/OSAKit|OSAScript|NSAppleScript/.test(MAIN_SWIFT + WATCH_OPS_SWIFT), false);
});

// ---------------------------------------------------------------------------
// Step 5: shared native process snapshot, hardened fallbacks, mock-double guard
// ---------------------------------------------------------------------------

test('Step 5: one native process snapshot serves every check inside 500 ms; failures are never cached', async () => {
  let calls = 0;
  let clock = 10_000;
  const client = {
    runningApps: async (keywords, _timeoutMs, opts) => {
      calls += 1;
      assert.deepEqual(keywords, []);
      assert.deepEqual(opts, { caseSensitive: true });
      return { apps: [{ pid: 7, command: PS_CMD }, { pid: 8, command: '/sbin/launchd' }, { pid: -1, command: 'bad' }] };
    },
  };
  const now = () => clock;
  const [a, b] = await Promise.all([
    bridge.getNativeProcessSnapshot(1000, { client, now }),
    bridge.getNativeProcessSnapshot(1000, { client, now }),
  ]);
  clock += 499;
  const c = await bridge.getNativeProcessSnapshot(1000, { client, now });
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a, c);
  assert.deepEqual(a.map(app => app.pid), [7, 8]);
  clock += 1;
  await bridge.getNativeProcessSnapshot(1000, { client, now });
  assert.equal(calls, 2, 'refreshed once the TTL passes');

  let failing = 0;
  const flaky = { runningApps: async () => { failing += 1; throw new Error('proc_pidpath_failed'); } };
  await assert.rejects(() => bridge.getNativeProcessSnapshot(1000, { client: flaky, now }), /proc_pidpath_failed/);
  await assert.rejects(() => bridge.getNativeProcessSnapshot(1000, { client: flaky, now }), /proc_pidpath_failed/);
  assert.equal(failing, 2, 'a failed read is retried, not cached');
});

test('Step 5: native ops and hardened fallbacks are enabled only with the real child_process builtins', () => {
  assert.equal(bridge.usesBuiltinChildProcess(builtinCp.exec, builtinCp.execFile, builtinCp.execFileSync), true);
  assert.equal(bridge.usesBuiltinChildProcess(() => {}, builtinCp.execFile, builtinCp.execFileSync), false);
  assert.equal(bridge.usesBuiltinChildProcess(builtinCp.exec, () => {}, builtinCp.execFileSync), false);
  assert.equal(bridge.usesBuiltinChildProcess(builtinCp.exec, builtinCp.execFile, () => ''), false);
  assert.match(MAIN_SOURCE, /nativeWatcherBridge\.canUseNativeProcessWatcher\(exec, execFile, execFileSync\)/);
  assert.match(MAIN_SOURCE, /nativeWatcherBridge\.usesBuiltinChildProcess\(exec, execFile, execFileSync\)/);
});

test('Step 5: mock-double suites still see the exact legacy lsof exec string (no execFile in scope)', async () => {
  const projectId = 'p-legacy';
  const psd = `${HOME}/Desktop/Legacy.psd`;
  const project = { id: projectId, status: 'watching', files: [], pendingFiles: [] };
  const harness = createLsofPollHarness({
    project,
    pids: [4242],
    pidToCmd: new Map([[4242, PS_CMD]]),
    includeExecFile: false,
  });
  harness.shell.exec = () => ({ stdout: `${lsofBlock(4242, [psd])}\n` });
  await harness.poll(projectId);
  assert.deepEqual(harness.calls.exec.map(call => call.cmd), ['/usr/sbin/lsof -F ptn -p 4242 2>/dev/null']);
  assert.deepEqual(harness.calls.staged, [psd]);
});

test('Step 5: without the native helper, production uses the hardened execFile lsof (no shell)', async () => {
  const projectId = 'p-hardened';
  const project = { id: projectId, status: 'watching', files: [], pendingFiles: [] };
  const harness = createLsofPollHarness({ project, pids: [11, 12], pidToCmd: new Map([[11, PS_CMD], [12, AI_CMD]]), hardened: true });
  await harness.poll(projectId);
  assert.equal(harness.calls.exec.length, 0);
  assert.deepEqual(harness.calls.execFile.map(call => [call.file, ...call.args]), [
    ['/usr/sbin/lsof', '-n', '-P', '-b', '-F', 'ptn', '-p', '11,12'],
  ]);
  assert.deepEqual({ timeout: harness.calls.execFile[0].opts.timeout, maxBuffer: harness.calls.execFile[0].opts.maxBuffer }, { timeout: 12000, maxBuffer: 16 << 20 });
});

test('Step 5: Illustrator detection uses the native snapshot, with the same recognizers, before any spawn', async () => {
  const run = async nativeCommands => {
    const spawns = [];
    const context = {
      path, String, RegExp,
      isActiveWatchingProject: id => id === 'p',
      getNativeProcessCommands: async () => nativeCommands,
      execFileAsync: async (file, args) => { spawns.push([file, ...args]); return { stdout: '' }; },
    };
    vm.createContext(context);
    vm.runInContext([extractTopLevelFunction('isIllustratorProcessCommand'), extractTopLevelFunction('isIllustratorRunningForLiveEvidence')].join('\n'), context);
    return { running: await context.isIllustratorRunningForLiveEvidence('p', 1), spawns };
  };
  assert.deepEqual(await run([AI_CMD, '/sbin/launchd']), { running: true, spawns: [] });
  assert.deepEqual(await run(['/Applications/Adobe Illustrator 2025/Adobe Illustrator 2025.app/Contents/MacOS/Adobe Illustrator']), { running: true, spawns: [] });
  assert.deepEqual(await run(['/Applications/Illustrator Helper.app/Contents/MacOS/Illustrator Helper Tool', PS_CMD]), { running: false, spawns: [] });
  const fallback = await run(null);
  assert.deepEqual(fallback.spawns[0], ['/usr/bin/pgrep', '-x', 'Adobe Illustrator'], 'native unavailable: the exact legacy spawns run');
});

test('Step 5: Photoshop and InDesign idle checks read the shared snapshot and keep the exact legacy shell strings as fallback', () => {
  const poll = extractTopLevelFunction('pollPsForProjectCore');
  assert.match(poll, /const photoshopNativeCommands = await getNativeProcessCommands\(\);/);
  assert.match(poll, /photoshopNativeCommands\.filter\(command => \/adobe photoshop\/i\.test\(command\)\)/);
  assert.match(poll, /"\/bin\/ps ax -o command= 2>\/dev\/null \| grep -i 'Adobe Photoshop' \| grep -v grep"/);
  assert.match(poll, /const indesignNativeCommands = await getNativeProcessCommands\(\);/);
  assert.match(poll, /indesignNativeCommands\.filter\(command => \/adobe indesign\/i\.test\(command\)\)/);
  assert.match(poll, /"\/bin\/ps ax -o command= 2>\/dev\/null \| grep -i 'Adobe InDesign' \| grep -v grep"/);
  // Same case-insensitive matching as `grep -i`.
  assert.equal(/adobe photoshop/i.test(PS_CMD), true);
  assert.equal(/adobe indesign/i.test('/Applications/Adobe InDesign 2026/Adobe InDesign 2026.app/Contents/MacOS/Adobe InDesign 2026'), true);
  // startWatching keeps its legacy ps/lsof arguments for mock doubles.
  const start = extractTopLevelFunction('startWatching');
  assert.match(start, /: \['ax', '-o', 'pid=', '-o', 'command='\]/);
  assert.match(start, /: \['-F', 'ptn', '-p', validPids\.join\(','\)\]/);
  assert.match(start, /\? \['-n', '-P', '-b', '-F', 'ptn', '-p', validPids\.join\(','\)\]/);
});

// ---------------------------------------------------------------------------
// Step 6: iCloud Drive, /Volumes scoping, bundle IDs
// ---------------------------------------------------------------------------

test('No missed assets: iCloud Desktop/Documents and this project\'s external drive are captured; other drives and the boot volume are not', async () => {
  const projectId = 'p-volumes';
  const root = '/Volumes/Studio SSD/Client A';
  const iCloud = `${HOME}/Library/Mobile Documents/com~apple~CloudDocs`;
  const expected = [
    `${root}/art/poster.psd`,
    `${root}/fonts/Brand.otf`,
    `${iCloud}/Desktop/moodboard.png`,
    `${iCloud}/Documents/Client A/brief.pdf`,
  ];
  const rejected = [
    '/Volumes/Other Drive/Client B/secret.psd',
    '/Volumes/Studio SSD/Client B/other.psd',
    `/Volumes/Macintosh HD${HOME}/Desktop/alias.psd`,
    '/Volumes/.timemachine/backup/old.psd',
    `${root}/art/texture.png`,
    `${HOME}/Library/Application Support/SomeApp/cache.psd`,
    `${iCloud}/Pictures/elsewhere.psd`,
  ];
  const project = { id: projectId, status: 'watching', files: [{ path: `${root}/main.psd`, source: 'scan-on-save' }], pendingFiles: [] };
  const harness = createLsofPollHarness({
    project,
    pids: [101],
    pidToCmd: new Map([[101, PS_CMD]]),
    nativeClient: fakeOpenFilesClient(pids => ({
      files: [...expected, ...rejected].map(filePath => ({ pid: pids[0], path: filePath })),
      complete: true,
      failedPids: [],
      pidErrors: {},
    })),
  });
  await harness.poll(projectId);
  assert.deepEqual(harness.calls.staged.sort(), [...expected].sort());
  assert.deepEqual(harness.calls.errors, []);
  // /Volumes never becomes an "allowed workspace dir" (images there need the project root and a workspace dir).
  const poll = extractTopLevelFunction('pollLsofForProjectCore');
  const allowed = poll.slice(poll.indexOf('const isInAllowedDir'), poll.indexOf(';', poll.indexOf('const isInAllowedDir')));
  assert.equal(allowed.includes('Volumes'), false);
});

test('Step 6: presentation apps accept iCloud Desktop/Documents like ~/Desktop and ~/Documents', () => {
  const context = { Object };
  vm.createContext(context);
  vm.runInContext(realWatcherDefinitions(), context);
  const keynote = '/Applications/Keynote Creator Studio.app/Contents/MacOS/Keynote';
  const iCloud = `${HOME}/Library/Mobile Documents/com~apple~CloudDocs`;
  assert.equal(context.isAllowedLsofPathForApp(`${iCloud}/Desktop/deck-photo.jpg`, keynote, HOME), true);
  assert.equal(context.isAllowedLsofPathForApp(`${iCloud}/Documents/deck-photo.jpg`, keynote, HOME), true);
  assert.equal(context.isAllowedLsofPathForApp(`${HOME}/Library/Caches/thumb.jpg`, keynote, HOME), false);
  assert.equal(context.isAllowedLsofPathForApp(`${iCloud}/Downloads-ish/x.jpg`, keynote, HOME), false);
});

test('Step 6: bundle IDs and process identities recognize Keynote/Pages/Numbers, Pixelmator Pro and every Affinity generation', () => {
  const bundleIds = vm.runInNewContext(`${extractTopLevelConst('DESIGN_APP_BUNDLE_IDS', ']);')}\nDESIGN_APP_BUNDLE_IDS`, { Set });
  for (const id of [
    'com.apple.Keynote', 'com.apple.Pages', 'com.apple.Numbers',
    'com.apple.iWork.Keynote', 'com.apple.iWork.Pages', 'com.apple.iWork.Numbers',
    'com.pixelmatorteam.pixelmator.x', 'com.apple.PixelmatorPro',
    'com.seriflabs.affinitydesigner', 'com.seriflabs.affinityphoto', 'com.seriflabs.affinitypublisher',
    'com.seriflabs.affinitydesigner2', 'com.seriflabs.affinityphoto2', 'com.seriflabs.affinitypublisher2',
    'com.canva.affinity',
  ]) assert.equal(bundleIds.has(id), true, id);

  const context = { Object };
  vm.createContext(context);
  vm.runInContext(realWatcherDefinitions(), context);
  const identity = command => JSON.parse(JSON.stringify(context.getDesignAppProcessIdentity(command)));
  assert.deepEqual(identity('/Applications/Affinity.app/Contents/MacOS/Affinity'), { name: 'Affinity', appFamily: 'affinity', bundleId: 'com.canva.affinity' });
  assert.equal(identity('/Applications/Affinity Designer 2.app/Contents/MacOS/Affinity Designer 2').appFamily, 'affinity-designer');
  assert.equal(identity('/Applications/Affinity Photo.app/Contents/MacOS/Affinity Photo').appFamily, 'affinity-photo');
  assert.equal(identity('/Applications/Pixelmator Pro.app/Contents/MacOS/Pixelmator Pro').bundleId, 'com.pixelmatorteam.pixelmator.x');
  assert.equal(identity('/Applications/Keynote Creator Studio.app/Contents/MacOS/Keynote').bundleId, 'com.apple.Keynote');
  assert.equal(identity('/Applications/Keynote.app/Contents/MacOS/Keynote').bundleId, 'com.apple.iWork.Keynote');
  assert.equal(vm.runInContext("DESIGN_APP_PROCESS_KEYWORDS.includes('Affinity')", context), true);
});

test('Step 6: iCloud scan dirs are added once and never duplicate an existing Spotlight root', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-icloud-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, dir));
  const iCloud = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  fs.mkdirSync(path.join(iCloud, 'Desktop'), { recursive: true });
  // iCloud Documents resolves to the same place as ~/Documents: must not be added twice.
  fs.symlinkSync(path.join(home, 'Documents'), path.join(iCloud, 'Documents'));

  const context = {
    path, fs,
    normalizeTrackedFilePath: p => {
      try { return fs.realpathSync.native(p).toLowerCase(); } catch (_) { return path.resolve(p).toLowerCase(); }
    },
  };
  vm.createContext(context);
  vm.runInContext(extractTopLevelFunction('appendICloudWorkspaceScanDirs'), context);
  const base = ['Desktop', 'Documents', 'Downloads'].map(dir => path.join(home, dir));
  const result = context.appendICloudWorkspaceScanDirs([...base], home);
  assert.deepEqual(result, [...base, path.join(iCloud, 'Desktop')]);
  const identities = result.map(dir => context.normalizeTrackedFilePath(dir));
  assert.equal(new Set(identities).size, identities.length, 'no duplicate Spotlight roots');
  // Missing iCloud folders add nothing.
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-icloud-bare-')));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  assert.deepEqual(context.appendICloudWorkspaceScanDirs([path.join(bare, 'Desktop')], bare), [path.join(bare, 'Desktop')]);
  // Both scan sites use it.
  assert.match(extractTopLevelFunction('pollLastUsedForProjectCore'), /const scanDirs = appendICloudWorkspaceScanDirs\(\[/);
  assert.equal(MAIN_SOURCE.split('const scanDirs = appendICloudWorkspaceScanDirs([').length - 1, 2);
});

test('Guard: main.js keeps exactly 19 crypto.randomUUID() calls', () => {
  assert.equal((MAIN_SOURCE.match(/\bcrypto\.randomUUID\(\)/gu) || []).length, 19);
});

test('known documents still scan on open, close and reopen, with fresh locator and scope checks', async () => {
  const doc = HOME + '/Desktop/Open.psd';
  const project = { id: 'watch', status: 'watching', files: [{ path: doc }], pendingFiles: [] };
  const pidToCmd = new Map([[123, PS_CMD]]);
  const h = createLsofPollHarness({ project, pids: [123], pidToCmd, hasLocators: true });
  const scopes = [];
  let reads = 0, open = true;
  h.context.getFreshActiveWatchingProject = () => { reads++; return project; };
  h.context.store.getWatcherPathIndex = () => new Set([doc]);
  h.context.mutateProject = () => assert.fail('known raw path entered mutation');
  h.context.getExactAppFamilyMarker = family => ['illustrator', 'photoshop'].includes(family) ? family : null;
  h.context.isIllustratorScopedFileAllowed = (_project, _entry, observation) => {
    scopes.push(observation.appFamily);
    return false;
  };
  h.shell.exec = () => ({ stdout: lsofBlock(123, open ? [doc] : []) });
  await h.poll(project.id);
  await h.poll(project.id);
  open = false;
  await h.poll(project.id);
  open = true;
  await h.poll(project.id);
  assert.equal(reads, 0);
  assert.deepEqual(h.calls.scanOnOpen, [doc, doc, doc]);
  assert.deepEqual(h.calls.locatorRefresh, [[doc], [doc], [], [doc]]);
  pidToCmd.set(123, AI_CMD);
  await h.poll(project.id);
  pidToCmd.set(123, '/Applications/Sketch.app/Contents/MacOS/Sketch');
  await h.poll(project.id);
  assert.deepEqual(scopes, ['illustrator', 'sketch']);
  assert.equal(reads, 2);
  assert.deepEqual(h.calls.errors, []);
});

test('WatchOps preserves all-PID proc_listallpids discovery without PROC_UID_ONLY narrowing', () => {
  const code = WATCH_OPS_SWIFT.replace(/\/\/[^\n]*/g, '');
  assert.equal(/\bPROC_UID_ONLY\b|\bproc_listpids\b/.test(WATCH_OPS_SWIFT), false,
    'WatchOps must not narrow process discovery to current UID or keep stale proc_listpids references');
  assert.match(code, /let estimated = proc_listallpids\(nil, 0\)/);
  assert.match(code, /let actualCount = proc_listallpids\(&pids, Int32\(byteCount\)\)/);
  assert.match(code, /allocCount\.multipliedReportingOverflow\(by: pidStride\)/);
  assert.match(code, /allocCount\.multipliedReportingOverflow\(by: 2\)/);
});

test('main.swift avoids process-wide disk I/O throttling and keeps interactive queues at default QoS', () => {
  const code = MAIN_SWIFT.replace(/\/\/[^\n]*/g, '');
  assert.equal(/\bsetiopolicy_np\b|\bIOPOL_THROTTLE\b|\bIOPOL_SCOPE_PROCESS\b/.test(code), false,
    'helper-wide disk I/O throttling would slow interactive Add Files, parsing, and Package operations');
  assert.equal(/DispatchQueue\([^\n]*(?:crate-helper\.read-only|crate-helper\.heavy-parse)[^\n]*qos:\s*\.(?:utility|background)/.test(code), false,
    'shared interactive read-only and heavy-parse queues must stay unthrottled at default QoS');
  assert.match(code, /static let readOnlyQueue = DispatchQueue\(label: "crate-helper\.read-only", attributes: \.concurrent\)/);
  assert.match(code, /static let heavyParseQueue = DispatchQueue\(label: "crate-helper\.heavy-parse"\)/);
});

test('WatchOps ASCII prefilters keep non-ASCII String/NSString fallback, bounded strnlen, and FsEventsOps self-ignore compatibility', () => {
  const watchCode = WATCH_OPS_SWIFT.replace(/\/\/[^\n]*/g, '');
  // Keyword prefilter: ASCII-only keywords, non-ASCII path bytes fall back to String, pathLen bounded.
  assert.match(watchCode, /exactKeywords\.allSatisfy \{ \$0\.utf8\.allSatisfy \{ \$0 < 128 \} \}/);
  assert.match(watchCode, /for i in 0\.\.<length where path\[i\] >= 128 \{ return true \}/);
  assert.match(watchCode, /mayMatchKeyword\(\$0, length: min\(Int\(pathLen\), \$0\.count\), keywords: asciiKeywords, caseSensitive: caseSensitive\)/);
  assert.match(watchCode, /let command = String\(cString: pathBuf\)/);
  // Extension prefilter: bounded strnlen(MAXPATHLEN), skips lone "." and non-ASCII filters, falls back on non-ASCII / trailing slash.
  assert.match(watchCode, /extensions\.allSatisfy \{ \$0\.hasPrefix\("\."\) && \$0 != "\." && \$0\.utf8\.allSatisfy \{ \$0 < 128 \} \}/);
  assert.match(watchCode, /if byte < 0 \{ return true \}/);
  assert.match(watchCode, /if byte == 47 \{ return i == path\.count - 1 \}/);
  assert.match(watchCode, /let length = strnlen\(path, Int\(MAXPATHLEN\)\)/);
  assert.match(watchCode, /let ext = "\." \+ \(\(filePath as NSString\)\.pathExtension\)\.lowercased\(\)/);
  // FsEventsOps keeps IgnoreSelf alongside required stream flags on its isolated watcher queue.
  const fsCode = FSEVENTS_OPS_SWIFT.replace(/\/\/[^\n]*/g, '');
  for (const flag of ['FileEvents', 'NoDefer', 'WatchRoot', 'IgnoreSelf']) {
    assert.match(fsCode, new RegExp(`kFSEventStreamCreateFlag${flag}\\b`));
  }
  assert.match(fsCode, /private static let queue = DispatchQueue\(label: "crate-helper\.fsevents", qos: \.utility\)/);
});
