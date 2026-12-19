'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bridge = require('../parsers/native-watcher-bridge');
const {
  NativeHelperClient,
  attachFsEventsStream,
} = require('../parsers/native-helper');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const WATCH_OPS_SWIFT = fs.readFileSync(path.join(ROOT, 'native/crate-helper/WatchOps.swift'), 'utf8');
const MAIN_SWIFT = fs.readFileSync(path.join(ROOT, 'native/crate-helper/main.swift'), 'utf8');
const FSEVENTS_SWIFT = fs.readFileSync(path.join(ROOT, 'native/crate-helper/FsEventsOps.swift'), 'utf8');

function extractTopLevelConst(name, terminator) {
  const start = MAIN_SOURCE.indexOf(`const ${name} =`);
  assert.ok(start >= 0, `Could not find const ${name}`);
  const end = MAIN_SOURCE.indexOf(terminator, start);
  assert.ok(end > start, `Could not find end of const ${name}`);
  return MAIN_SOURCE.slice(start, end + terminator.length);
}

function extractTopLevelFunction(name) {
  let start = MAIN_SOURCE.indexOf(`\nasync function ${name}(`);
  if (start === -1) start = MAIN_SOURCE.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `Could not find function ${name}`);
  start += 1;
  const openParen = MAIN_SOURCE.indexOf('(', start);
  assert.ok(openParen > start, `Could not find parameter list for ${name}`);
  let parenDepth = 0;
  let closeParen = -1;
  for (let i = openParen; i < MAIN_SOURCE.length; i += 1) {
    if (MAIN_SOURCE[i] === '(') parenDepth += 1;
    else if (MAIN_SOURCE[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { closeParen = i; break; }
    }
  }
  assert.ok(closeParen > openParen, `Could not find end of parameter list for ${name}`);
  const openBrace = MAIN_SOURCE.indexOf('{', closeParen);
  assert.ok(openBrace > closeParen, `Could not find opening brace for ${name}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openBrace; i < MAIN_SOURCE.length; i += 1) {
    const ch = MAIN_SOURCE[i];
    const next = MAIN_SOURCE[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === '\'') { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return MAIN_SOURCE.slice(start, i + 1);
    }
  }
  assert.fail(`Could not find closing brace for ${name}`);
}

const HOME = '/Users/synthetic-designer';
const PS_CMD = '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app/Contents/MacOS/Adobe Photoshop 2026';
const FIGMA_CMD = '/Applications/Figma.app/Contents/MacOS/Figma';
const FIGMA_HELPER_CMD = '/Applications/Figma.app/Contents/Frameworks/Figma Helper (Renderer).app/Contents/MacOS/Figma Helper (Renderer)';
const FIGMA_AGENT_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/FigmaAgent';

// ---------------------------------------------------------------------------
// 1. Swift & bridge contracts
// ---------------------------------------------------------------------------

test('WatchOps.swift, main.swift, and FsEventsOps.swift expose tiered VM scanning and 500 ms coalescing', () => {
  assert.match(WATCH_OPS_SWIFT, /includeVmRegions: Bool = true/);
  assert.match(WATCH_OPS_SWIFT, /if includeVmRegions \{/);
  assert.match(WATCH_OPS_SWIFT, /"vmRegionsScanned": includeVmRegions/);
  assert.match(WATCH_OPS_SWIFT, /"vmOnlyFiles": vmOnlyResults/);
  assert.match(MAIN_SWIFT, /let includeVmRegions = \(req\["includeVmRegions"\] as\? Bool\) \?\? true/);
  assert.match(MAIN_SWIFT, /includeVmRegions: includeVmRegions/);
  assert.match(FSEVENTS_SWIFT, /streamLatencySeconds: CFTimeInterval = 0\.5\n/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagNoDefer/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagIgnoreSelf/);
});

test('NativeHelperClient.openFiles preserves default payload and sends includeVmRegions:false only when requested', async () => {
  const client = new NativeHelperClient({ binaryPath: '/nonexistent' });
  const dispatched = [];
  client.call = async (op, payload, timeoutMs) => {
    dispatched.push({ op, payload, timeoutMs });
    return { files: [], complete: true, failedPids: [], pidErrors: {} };
  };

  await client.openFiles([101], ['.psd'], 5000);
  await client.openFiles([101], ['.psd'], 5000, { includeVmRegions: true });
  await client.openFiles([101], ['.psd'], 5000, { includeVmRegions: false });

  assert.deepEqual(dispatched, [
    { op: 'open_files', payload: { pids: [101], extensions: ['.psd'] }, timeoutMs: 5000 },
    { op: 'open_files', payload: { pids: [101], extensions: ['.psd'] }, timeoutMs: 5000 },
    { op: 'open_files', payload: { pids: [101], extensions: ['.psd'], includeVmRegions: false }, timeoutMs: 5000 },
  ]);
});

test('pollNativeOpenFilesPartial propagates includeVmRegions, vmRegionsScanned, and healthy-only vmOnlyFiles', async () => {
  const seenOptions = [];
  const fakeClient = {
    openFiles: async (pids, _ext, _timeout, options) => {
      seenOptions.push({ pids: [...pids], options: { ...options } });
      if (options.includeVmRegions === false) {
        return {
          files: [{ pid: 101, path: `${HOME}/Desktop/fd.psd` }],
          complete: true,
          failedPids: [],
          pidErrors: {},
          vmRegionsScanned: false,
          vmOnlyFiles: [],
        };
      }
      return {
        files: [
          { pid: 101, path: `${HOME}/Desktop/fd.psd` },
          { pid: 101, path: `${HOME}/Desktop/mapped.psd` },
          { pid: 202, path: `${HOME}/Desktop/failed.psd` },
        ],
        complete: false,
        failedPids: [202],
        pidErrors: { '202': 'vm_limit' },
        vmRegionsScanned: true,
        vmOnlyFiles: [
          { pid: 101, path: `${HOME}/Desktop/mapped.psd` },
          { pid: 202, path: `${HOME}/Desktop/failed.psd` },
        ],
      };
    },
  };

  const full = await bridge.pollNativeOpenFilesPartial([101, 202], 5000, {
    client: fakeClient,
    extensions: ['.psd'],
    includeVmRegions: true,
  });
  assert.equal(full.vmRegionsScanned, true);
  assert.deepEqual(full.healthyPids, [101]);
  assert.deepEqual(full.retryPids, [202]);
  assert.deepEqual(full.vmOnlyFiles, [{ pid: 101, path: `${HOME}/Desktop/mapped.psd` }]);

  const fdOnly = await bridge.pollNativeOpenFilesPartial([101], 5000, {
    client: fakeClient,
    extensions: ['.psd'],
    includeVmRegions: false,
  });
  assert.equal(fdOnly.vmRegionsScanned, false);
  assert.deepEqual(fdOnly.vmOnlyFiles, []);
  assert.equal(seenOptions[0].options.includeVmRegions, undefined);
  assert.equal(seenOptions[1].options.includeVmRegions, false);
});

// ---------------------------------------------------------------------------
// 2. Non-editor background agent exclusion (FigmaAgent)
// ---------------------------------------------------------------------------

test('FigmaAgent is excluded from design-app eligibility while Figma Desktop and its helpers stay eligible', async () => {
  let nativeResult = {
    pids: [10, 11, 12],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_CMD],
      [11, FIGMA_CMD],
      [12, FIGMA_HELPER_CMD],
    ]),
  };
  let useNative = true;
  let psStdout = [
    `10 ${FIGMA_AGENT_CMD}`,
    '13 FigmaAgent',
    `11 ${FIGMA_CMD}`,
    `12 ${FIGMA_HELPER_CMD}`,
  ].join('\n');

  const context = {
    Object, Set, Map, Array, String, Number, parseInt,
    canUseNativeProcessWatcher: () => useNative,
    canUseHardenedProcessFallback: () => true,
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => nativeResult,
    },
    execFile: (_file, _args, _opts, cb) => queueMicrotask(() => cb(null, psStdout)),
    exec: (_cmd, _opts, cb) => queueMicrotask(() => cb(null, psStdout)),
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('NON_EDITOR_BACKGROUND_AGENT_PROCESS_PATTERNS', ']);'),
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('isEligibleDesignAppProcessCommand'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
    extractTopLevelFunction('getRunningDesignAppPids'),
  ].join('\n'), context);

  assert.equal(context.isExcludedBackgroundAgentProcessCommand(FIGMA_AGENT_CMD), true);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand('/Applications/Figma.app/Contents/Resources/FigmaAgent.app/Contents/MacOS/FigmaAgent'), true);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand('FigmaAgent'), true);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand(FIGMA_CMD), false);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand(FIGMA_HELPER_CMD), false);

  assert.equal(context.getDesignAppProcessIdentity(FIGMA_AGENT_CMD), null);
  assert.equal(context.getDesignAppProcessIdentity(FIGMA_CMD).appFamily, 'figma');
  assert.equal(context.getDesignAppProcessIdentity(FIGMA_HELPER_CMD).appFamily, 'figma');

  const query = () => new Promise(resolve => context.getRunningDesignAppPids((pids, pidToCmd) => resolve({ pids, pidToCmd })));

  // Native path with FigmaAgent + Figma Desktop + Figma Helper
  const res1 = await query();
  assert.deepEqual([...res1.pids], [11, 12]);
  assert.equal(res1.pidToCmd.has(10), false);

  // Native path with ONLY FigmaAgent -> empty (no design editor running)
  nativeResult = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_CMD]]) };
  const res2 = await query();
  assert.deepEqual([...res2.pids], []);

  // Legacy /bin/ps path filters FigmaAgent identically
  useNative = false;
  const res3 = await query();
  assert.deepEqual([...res3.pids], [11, 12]);

  psStdout = `10 ${FIGMA_AGENT_CMD}\n13 FigmaAgent\n`;
  const res4 = await query();
  assert.deepEqual([...res4.pids], []);
});

// ---------------------------------------------------------------------------
// 3. Tiered VM-map scanning & scan-on-close parity in pollLsofForProjectCore
// ---------------------------------------------------------------------------

function createTieredLsofHarness({ initialNow = 1_700_000_000_000 } = {}) {
  let now = initialNow;
  let currentPids = [];
  let currentPidToCmd = new Map();
  let wakeCatchUpNext = false;
  const project = { id: 'proj-1', status: 'watching', files: [], pendingFiles: [] };
  const openFilesCalls = [];
  const scanOnOpenCalls = [];
  const shellLsofCalls = [];
  let nativeResponder = async () => ({ files: [], complete: true, failedPids: [], pidErrors: {}, vmRegionsScanned: true, vmOnlyFiles: [] });

  const FakeDate = class extends Date {
    static now() { return now; }
  };

  const context = {
    path,
    os: { homedir: () => HOME },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Set, Map, Array, String, Number, Promise, Error, parseInt, Object, JSON,
    Date: FakeDate,
    lsofInProgress: new Set(),
    designAppRunningCache: new Map(),
    scannedDesignFiles: new Map(),
    designFilePids: new Map(),
    lastFileActivity: new Map(),
    inactivityNotified: new Set(),
    LIVE_CAPTURE_STATES: { OBSERVED: 'observed', PENDING: 'pending' },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add', PENDING_CANDIDATE: 'pending-candidate' },
    store: { hasWorkingSourceLocators: () => false },
    figmaProjectCacheDirPath: id => `${HOME}/.crate/figma-assets/${id}`,
    isDeferredFigmaAssetFile: () => false,
    isActiveWatchingProject: () => true,
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    getFreshActiveWatchingProject: () => project,
    getRunningDesignAppPids: cb => cb([...currentPids], new Map(currentPidToCmd)),
    getExactAppFamilyMarker: family => family,
    isIllustratorScopedFileAllowed: () => true,
    runScanOnOpen: async (_projectId, filePath) => { scanOnOpenCalls.push({ at: now, filePath }); return null; },
    refreshWorkingSourceLocators: async () => {},
    createIllustratorProjectFilePathSnapshot: files => ({ paths: files.map(f => f.path).filter(Boolean) }),
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    normalizeTrackedFilePath: p => (typeof p === 'string' ? p : ''),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    getKnownPackageOutputPaths: () => new Set(),
    stageLiveObservedFile: (proj, entry) => {
      proj.files.push(entry);
      return { changed: true, evidenceChanged: false, decision: 'direct-add' };
    },
    recordLsofAcceptedFileProvenance: () => {},
    deduplicateFiles: files => files,
    mutateProject: (_id, fn) => fn(project),
    sendProjectFileStateToRenderer: () => {},
    finishLsofPoll: (id, onComplete) => { context.lsofInProgress.delete(id); onComplete(); },
    canUseNativeProcessWatcher: () => true,
    canUseHardenedProcessFallback: () => true,
    getBackgroundPollingWakeEpoch: () => 1,
    isBackgroundPollingSuspended: () => false,
    consumePendingWakeCatchUp: () => {
      if (!wakeCatchUpNext) return false;
      wakeCatchUpNext = false;
      return true;
    },
    nativeWatcherBridge: {
      pollNativeOpenFilesPartial: (validPids, timeoutMs, options) => {
        openFilesCalls.push({
          at: now,
          pids: [...validPids],
          includeVmRegions: options?.includeVmRegions !== false,
        });
        return bridge.pollNativeOpenFilesPartial(validPids, timeoutMs, {
          ...options,
          client: { openFiles: (pids, ext, t, opts) => nativeResponder(pids, ext, t, opts) },
        });
      },
      getLsofReportedPids: bridge.getLsofReportedPids,
    },
    execFile: (file, args, _opts, cb) => {
      shellLsofCalls.push({ file, args: [...args] });
      queueMicrotask(() => cb(null, ''));
    },
    exec: (_cmd, _opts, cb) => queueMicrotask(() => cb(null, '')),
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('SCAN_ON_OPEN_EXTENSIONS', ']);'),
    extractTopLevelConst('DESIGN_FILE_EXTENSIONS', ']);'),
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    extractTopLevelConst('LOCAL_ADOBE_CONTINUATION_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_IMAGE_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_SKIP_APPS', '];'),
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('NON_EDITOR_BACKGROUND_AGENT_PROCESS_PATTERNS', ']);'),
    extractTopLevelConst('PRESENTATION_PROCESS_APP_FAMILIES', ']);'),
    extractTopLevelConst('getNativeOpenFileExtensions', '])];'),
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
    extractTopLevelFunction('isAllowedLsofPathForApp'),
    extractTopLevelConst('LSOF_VM_REGION_POLL_MS', ';'),
    extractTopLevelConst('lsofVmScanState', ';'),
    extractTopLevelFunction('getOrResetLsofVmScanState'),
    extractTopLevelFunction('clearLsofVmScanState'),
    extractTopLevelFunction('invalidateLsofVmScanCadenceForWake'),
    extractTopLevelFunction('parseOpenFilesByPidFromLsofText'),
    extractTopLevelFunction('filterOutPidsFromLsofText'),
    extractTopLevelFunction('recordFullVmScanStateForPartial'),
    extractTopLevelFunction('pollLsofForProjectCore'),
  ].join('\n'), context);

  return {
    context,
    openFilesCalls,
    scanOnOpenCalls,
    shellLsofCalls,
    setNow: v => { now = v; },
    advance: ms => { now += ms; },
    setApps: entries => {
      currentPids = entries.map(e => e.pid);
      currentPidToCmd = new Map(entries.map(e => [e.pid, e.cmd]));
    },
    setNativeResponder: fn => { nativeResponder = fn; },
    triggerWakeCatchUp: () => { wakeCatchUpNext = true; },
    poll: (token = 1) => new Promise(resolve => context.pollLsofForProjectCore('proj-1', token, resolve, null)),
  };
}

test('tiered VM-map scanning runs full scan on first sight, FD-only on intermediate 3s ticks, and full scan at 30s or on new/reused PID or wake', async () => {
  const h = createTieredLsofHarness();
  const doc = `${HOME}/Desktop/hero.psd`;
  h.setApps([{ pid: 100, cmd: PS_CMD }]);
  h.setNativeResponder(async (pids, _ext, _t, opts) => ({
    files: pids.includes(100) ? [{ pid: 100, path: doc }] : [],
    complete: true,
    failedPids: [],
    pidErrors: {},
    vmRegionsScanned: opts?.includeVmRegions !== false,
    vmOnlyFiles: [],
  }));

  // Tick 1: first sight -> full FD + VM
  await h.poll();
  assert.deepEqual(h.openFilesCalls.map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [100], vm: true },
  ]);

  // Tick 2 (+3s): steady state -> FD-only
  h.advance(3000);
  await h.poll();
  assert.deepEqual(h.openFilesCalls.at(-1), { at: h.openFilesCalls.at(-1).at, pids: [100], includeVmRegions: false });

  // Tick 3 (+3s): new PID 200 appears -> ONLY PID 200 gets full FD + VM; PID 100 stays FD-only
  h.advance(3000);
  h.setApps([{ pid: 100, cmd: PS_CMD }, { pid: 200, cmd: FIGMA_CMD }]);
  const beforeNewPid = h.openFilesCalls.length;
  await h.poll();
  assert.deepEqual(h.openFilesCalls.slice(beforeNewPid).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [200], vm: true },
    { pids: [100], vm: false },
  ]);

  // Tick 4 (+3s): PID 200 reused with a different command -> full FD + VM for PID 200 only
  h.advance(3000);
  h.setApps([{ pid: 100, cmd: PS_CMD }, { pid: 200, cmd: FIGMA_HELPER_CMD }]);
  const beforeReuse = h.openFilesCalls.length;
  await h.poll();
  assert.deepEqual(h.openFilesCalls.slice(beforeReuse).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [200], vm: true },
    { pids: [100], vm: false },
  ]);

  // Tick 5 (+3s, total +12s < 30s): wake catch-up forces full FD + VM on all PIDs
  h.advance(3000);
  h.triggerWakeCatchUp();
  const beforeWake = h.openFilesCalls.length;
  await h.poll();
  assert.deepEqual(h.openFilesCalls.slice(beforeWake).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [100, 200], vm: true },
  ]);

  // Tick 6 (+30s since last full sweep): periodic 30s full FD + VM sweep runs
  h.advance(30000);
  const beforePeriodic = h.openFilesCalls.length;
  await h.poll();
  assert.deepEqual(h.openFilesCalls.slice(beforePeriodic).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [100, 200], vm: true },
  ]);
});

test('FD-backed close triggers immediate targeted VM verification and scan-on-close; FD->mmap transition never false-closes', async () => {
  const h = createTieredLsofHarness();
  const fdDoc = `${HOME}/Desktop/fd-doc.psd`;
  const mmapDoc = `${HOME}/Desktop/mmap-transition.psd`;
  h.setApps([{ pid: 100, cmd: PS_CMD }, { pid: 200, cmd: FIGMA_CMD }]);

  // Tick 1 (full): both files open via FD
  let mode = 'both-fd';
  h.setNativeResponder(async (pids, _ext, _t, opts) => {
    const includeVm = opts?.includeVmRegions !== false;
    const files = [];
    const vmOnlyFiles = [];
    if (pids.includes(100)) {
      if (mode === 'both-fd') files.push({ pid: 100, path: fdDoc });
      // When mode === 'closed-and-mmapped', PID 100 truly closed fdDoc (neither FD nor VM)
    }
    if (pids.includes(200)) {
      if (mode === 'both-fd') {
        files.push({ pid: 200, path: mmapDoc });
      } else if (includeVm) {
        // PID 200 closed FD but kept mmapDoc mapped in VM!
        files.push({ pid: 200, path: mmapDoc });
        vmOnlyFiles.push({ pid: 200, path: mmapDoc });
      }
    }
    return { files, complete: true, failedPids: [], pidErrors: {}, vmRegionsScanned: includeVm, vmOnlyFiles };
  });

  await h.poll();
  assert.equal(h.scanOnOpenCalls.length, 2); // initial scan-on-open for both

  // Tick 2 (+3s, FD-only): PID 100 truly closes fdDoc; PID 200 transitions mmapDoc from FD -> mmap!
  h.advance(3000);
  mode = 'closed-and-mmapped';
  const before = h.openFilesCalls.length;
  await h.poll();

  // First call: FD-only for [100, 200]. Second call: targeted full VM verification for [100, 200].
  assert.deepEqual(h.openFilesCalls.slice(before).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [100, 200], vm: false },
    { pids: [100, 200], vm: true },
  ]);
  // ONLY fdDoc fires scan-on-close immediately on this 3s tick; mmapDoc MUST NOT false-close!
  assert.deepEqual(h.scanOnOpenCalls.slice(2).map(c => c.filePath), [fdDoc]);

  // Tick 3 (+3s, FD-only): mmapDoc is now tracked as VM-only -> zero targeted VM calls, zero false scan-on-close!
  h.advance(3000);
  const beforeTick3 = h.openFilesCalls.length;
  await h.poll();
  assert.deepEqual(h.openFilesCalls.slice(beforeTick3).map(c => ({ pids: c.pids, vm: c.includeVmRegions })), [
    { pids: [100, 200], vm: false },
  ]);
  assert.equal(h.scanOnOpenCalls.length, 3);

  // Tick 4 (+3s): PID 200 exits -> immediate scan-on-close for VM-only mmapDoc!
  h.advance(3000);
  h.setApps([{ pid: 100, cmd: PS_CMD }]);
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls.slice(3).map(c => c.filePath), [mmapDoc]);
});

test('VM-only mapped file on still-alive PID closes on the next 30s full VM sweep without false closes beforehand', async () => {
  const h = createTieredLsofHarness();
  const vmDoc = `${HOME}/Desktop/mapped-only.psd`;
  h.setApps([{ pid: 300, cmd: PS_CMD }]);

  let mapped = true;
  h.setNativeResponder(async (pids, _ext, _t, opts) => {
    const includeVm = opts?.includeVmRegions !== false;
    const files = includeVm && mapped && pids.includes(300) ? [{ pid: 300, path: vmDoc }] : [];
    const vmOnlyFiles = includeVm && mapped && pids.includes(300) ? [{ pid: 300, path: vmDoc }] : [];
    return { files, complete: true, failedPids: [], pidErrors: {}, vmRegionsScanned: includeVm, vmOnlyFiles };
  });

  // Tick 1: initial full sweep discovers VM-only file
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls.map(c => c.filePath), [vmDoc]);

  // Intermediate FD-only ticks: zero VM scans and zero false closes
  h.advance(3000);
  await h.poll();
  assert.equal(h.openFilesCalls.at(-1).includeVmRegions, false);
  assert.equal(h.scanOnOpenCalls.length, 1);

  // Unmap the file, then advance to the 30s full sweep -> scan-on-close fires cleanly
  mapped = false;
  h.advance(27000);
  await h.poll();
  assert.equal(h.openFilesCalls.at(-1).includeVmRegions, true);
  assert.deepEqual(h.scanOnOpenCalls.map(c => c.filePath), [vmDoc, vmDoc]);
});

// ---------------------------------------------------------------------------
// 4. Spotlight mdfind gating when native FSEvents is ready & covering scanDirs
// ---------------------------------------------------------------------------

function createLastUsedGatingHarness({ initialNow = 1_700_000_000_000 } = {}) {
  let now = initialNow;
  let mdfindCalls = 0;
  let mdfindShouldFail = false;
  let wakeCatchUpNext = false;
  const project = { id: 'proj-1', status: 'watching', watchStartedAt: initialNow - 60_000, files: [], pendingFiles: [] };
  const dirs = [`${HOME}/Desktop`, `${HOME}/Documents`, `${HOME}/Downloads`];
  const existingDirs = new Set(dirs);
  const subscriptions = new Map();

  const FakeDate = class extends Date {
    static now() { return now; }
  };

  const context = {
    path,
    os: { homedir: () => HOME },
    fs: { existsSync: d => existingDirs.has(d) },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Set, Map, Array, String, Number, Promise, Error, Object, Buffer,
    Date: FakeDate,
    acceptedSourceWatchSubscriptions: subscriptions,
    designAppRunningCache: new Map([['proj-1', true]]),
    isActiveWatchingProject: () => true,
    captureAccountCurrent: () => () => true,
    getBackgroundPollingWakeEpoch: () => 1,
    isBackgroundPollingSuspended: () => false,
    isDesignAppEligibilityPendingWake: () => false,
    consumePendingWakeCatchUp: () => {
      if (!wakeCatchUpNext) return false;
      wakeCatchUpNext = false;
      return true;
    },
    store: { getWatcherPathIndex: () => null },
    getProjectByIdFast: () => project,
    appendICloudWorkspaceScanDirs: base => [...base],
    normalizeTrackedFilePath: p => String(p || '').toLowerCase(),
    getKnownPackageOutputPaths: () => new Set(),
    isAutoCaptureExcludedPath: () => false,
    getNormalizedPathSet: () => new Set(),
    mutateProject: () => null,
    sendProjectFileStateToRenderer: () => {},
    execFileAsync: async (cmd) => {
      assert.equal(cmd, '/usr/bin/mdfind');
      mdfindCalls += 1;
      if (mdfindShouldFail) throw new Error('spotlight-busy');
      return { stdout: Buffer.from('') };
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_IMAGE_EXTENSIONS', ']);'),
    extractTopLevelConst('LAST_USED_NATIVE_FSEVENTS_RECONCILE_MS', ';'),
    extractTopLevelConst('lastUsedMdfindPollAt', ';'),
    extractTopLevelFunction('clearLastUsedMdfindState'),
    extractTopLevelFunction('markLastUsedMdfindDue'),
    extractTopLevelFunction('isNativeFsEventsCoveringLastUsedDirs'),
    extractTopLevelFunction('pollLastUsedForProjectCore'),
  ].join('\n'), context);

  return {
    context,
    dirs,
    existingDirs,
    subscriptions,
    getMdfindCalls: () => mdfindCalls,
    setMdfindShouldFail: v => { mdfindShouldFail = v; },
    triggerWakeCatchUp: () => { wakeCatchUpNext = true; },
    advance: ms => { now += ms; },
    poll: (token = 1, observed = null) => context.pollLastUsedForProjectCore('proj-1', token, null, () => true, observed),
  };
}

test('mdfind runs every 60s when FSEvents is ready and covering all scanDirs, but runs immediately on start, wake, rescan, fallback, error, or uncovered root', async () => {
  const h = createLastUsedGatingHarness();
  const normalizedRoots = h.dirs.map(d => d.toLowerCase());

  // 1. Before FSEvents stream is ready (nativeStreamReady: false), 10s mdfind runs normally
  h.subscriptions.set('proj-1', {
    activationToken: 1,
    nativeEvents: true,
    nativeStreamReady: false,
    roots: normalizedRoots,
  });
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 1);
  h.advance(10_000);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 2);

  // 2. Once FSEvents stream is ready & covering all roots, intermediate 10s polls skip mdfind until 60s
  h.subscriptions.get('proj-1').nativeStreamReady = true;
  for (let i = 0; i < 5; i += 1) {
    h.advance(10_000);
    await h.poll(1);
  }
  assert.equal(h.getMdfindCalls(), 2, 'skipped 5 intermediate 10s polls while FSEvents ready');

  // At +60s since last mdfind, safety-net reconciliation runs once
  h.advance(10_000);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 3);

  // 3. Wake catch-up runs mdfind immediately even at +10s
  h.advance(10_000);
  h.triggerWakeCatchUp();
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 4);

  // 4. FSEvents rescan marks mdfind due on the very next 10s tick
  h.advance(10_000);
  h.context.markLastUsedMdfindDue('proj-1');
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 5);

  // 5. Failed mdfind does not arm the 60s cooldown (next 10s tick retries)
  h.advance(60_000);
  h.setMdfindShouldFail(true);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 6);
  h.setMdfindShouldFail(false);
  h.advance(10_000);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 7);

  // 6. If a workspace dir is not covered by FSEvents roots, mdfind reverts to 10s
  h.subscriptions.get('proj-1').roots = normalizedRoots.slice(0, 2);
  h.advance(10_000);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 8);

  // 7. FSEvents fallback (nativeEvents: false) reverts immediately to 10s
  h.subscriptions.get('proj-1').roots = normalizedRoots;
  h.subscriptions.get('proj-1').nativeEvents = false;
  h.subscriptions.get('proj-1').nativeStreamReady = false;
  h.advance(10_000);
  await h.poll(1);
  assert.equal(h.getMdfindCalls(), 9);
});

test('attachFsEventsStream fires onReady after stream.ready and onRescan on rescan signals', async () => {
  const readyCalls = [];
  const rescanCalls = [];
  let resolveReady;
  let capturedHandlers = null;
  const fakeWatcher = {
    add: () => fakeWatcher,
    unwatch: () => fakeWatcher,
    close: async () => {},
    emit: () => {},
    once: () => {},
  };
  const fakeClient = {
    openStream: (_cfg, handlers) => {
      capturedHandlers = handlers;
      return {
        ready: new Promise(resolve => { resolveReady = resolve; }),
        update: async () => {},
        close: async () => {},
      };
    },
  };

  attachFsEventsStream({
    client: fakeClient,
    watcher: fakeWatcher,
    roots: [`${HOME}/Desktop`],
    primaryExtensions: ['.psd'],
    lastUsedExtensions: ['.psd', '.png'],
    onReady: () => readyCalls.push('ready'),
    onRescan: (reason, eventPath) => rescanCalls.push({ reason, eventPath }),
  });

  await Promise.resolve();
  assert.equal(readyCalls.length, 0);
  resolveReady();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(readyCalls, ['ready']);

  capturedHandlers.onEvent({ type: 'rescan', reason: 'kernel_dropped', path: null });
  assert.deepEqual(rescanCalls, [{ reason: 'kernel_dropped', eventPath: null }]);

  await fakeWatcher.close();
});
