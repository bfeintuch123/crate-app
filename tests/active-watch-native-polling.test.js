'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bridge = require('../parsers/native-watcher-bridge');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const WATCH_OPS_SWIFT = fs.readFileSync(path.join(ROOT, 'native/crate-helper/WatchOps.swift'), 'utf8');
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
const FIGMA_AGENT_REAL_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_AGENT_LEGACY_CMD = '/Users/Jane Doe/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/FigmaAgent';
const FIGMA_AGENT_BUNDLED_CMD = '/Applications/Figma.app/Contents/Resources/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_DAEMON_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaDaemon.app/Contents/MacOS/FigmaDaemon';

// ---------------------------------------------------------------------------
// 1. Confirmed FigmaAgent exclusion (Opus B1 + Astra B5)
// ---------------------------------------------------------------------------

test('only confirmed FigmaAgent executables are excluded; FigmaDaemon, real editors, parent dirs, and CLI args stay eligible', () => {
  const context = { Object };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('NON_EDITOR_BACKGROUND_AGENT_PROCESS_PATTERNS', ']);'),
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('isEligibleDesignAppProcessCommand'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
  ].join('\n'), context);

  const shouldExclude = [
    FIGMA_AGENT_REAL_CMD,
    `${FIGMA_AGENT_REAL_CMD} --port 44950`,
    FIGMA_AGENT_LEGACY_CMD,
    FIGMA_AGENT_BUNDLED_CMD,
    'figma_agent',
    'figma_agent --port 44950',
    'FigmaAgent',
  ];
  for (const cmd of shouldExclude) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd), true, `must exclude: ${cmd}`);
    assert.equal(context.isEligibleDesignAppProcessCommand(cmd), false, `must not be eligible: ${cmd}`);
    assert.equal(context.getDesignAppProcessIdentity(cmd), null, `identity must be null: ${cmd}`);
  }

  const mustKeepEligible = [
    FIGMA_CMD,
    FIGMA_HELPER_CMD,
    FIGMA_DAEMON_CMD,
    'FigmaDaemon',
    '/Applications/Figma.app/Contents/MacOS/Figma --open /tmp/FigmaAgent Project.fig',
    '/Applications/Figma.app/Contents/MacOS/Figma --open /tmp/figma_agent.fig',
    '/Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma',
    '/Applications/FigmaAgent.app/Contents/MacOS/Figma',
    `/Applications/Figma.app/Contents/MacOS/Figma ${FIGMA_AGENT_REAL_CMD}`,
    `/Applications/Visual Studio Code.app/Contents/MacOS/Electron ${FIGMA_AGENT_REAL_CMD}`,
    '/Users/synthetic-designer/Library/Application Support/Figma/MyFigmaAgent.app/Contents/MacOS/figma_agent',
    '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent_wrapper',
  ];
  for (const cmd of mustKeepEligible) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd), false, `must not exclude: ${cmd}`);
    assert.equal(context.isEligibleDesignAppProcessCommand(cmd), true, `must remain eligible: ${cmd}`);
    assert.ok(context.getDesignAppProcessIdentity(cmd), `identity must resolve: ${cmd}`);
  }

  // Unrelated tools invoked with a FigmaAgent path as an argument are never excluded by the agent regex either.
  assert.equal(
    context.isExcludedBackgroundAgentProcessCommand(`/usr/bin/open ${FIGMA_AGENT_REAL_CMD}`),
    false
  );
  assert.equal(
    context.isExcludedBackgroundAgentProcessCommand('/Users/synthetic-designer/Library/Application Support/Figma/figma-node'),
    false
  );
});

test('getRunningDesignAppPids excludes real figma_agent on both native and /bin/ps paths without dropping FigmaDaemon or real Figma editors', async () => {
  let nativeResult = {
    pids: [10, 11, 12, 13, 14],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_CMD],
      [12, FIGMA_HELPER_CMD],
      [13, FIGMA_DAEMON_CMD],
      [14, '/Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma'],
    ]),
  };
  let useNative = true;
  let psStdout = [
    `10 ${FIGMA_AGENT_REAL_CMD} --port 44950`,
    '15 figma_agent',
    `11 ${FIGMA_CMD} --open /tmp/FigmaAgent Project.fig`,
    `12 ${FIGMA_HELPER_CMD}`,
    `13 ${FIGMA_DAEMON_CMD}`,
    '14 /Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma',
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

  const query = () => new Promise(resolve => context.getRunningDesignAppPids((pids, pidToCmd) => resolve({ pids, pidToCmd })));

  // Native path drops only PID 10 (figma_agent)
  const nativeMixed = await query();
  assert.deepEqual([...nativeMixed.pids], [11, 12, 13, 14]);
  assert.equal(nativeMixed.pidToCmd.has(10), false);

  // Native path with ONLY figma_agent running -> empty (no design editor eligible)
  nativeResult = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD]]) };
  const nativeAgentOnly = await query();
  assert.deepEqual([...nativeAgentOnly.pids], []);

  // Legacy /bin/ps path drops PID 10 and bare PID 15 (figma_agent), preserves 11-14
  useNative = false;
  const psMixed = await query();
  assert.deepEqual([...psMixed.pids], [11, 12, 13, 14]);

  psStdout = `10 ${FIGMA_AGENT_REAL_CMD}\n15 figma_agent\n`;
  const psAgentOnly = await query();
  assert.deepEqual([...psAgentOnly.pids], []);
});

test('isFileOpenByDesignApp ignores figma_agent on both native and /bin/ps paths while keeping real editors', async () => {
  const targetFile = `${HOME}/Desktop/design.fig`;
  let useNative = true;
  let nativeApps = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD]]) };
  let nativeOpenCalls = 0;
  let psStdout = `10 ${FIGMA_AGENT_REAL_CMD}\n`;

  const context = {
    Object, Set, Map, Array, String, Number, parseInt,
    fs: { realpathSync: { native: p => p } },
    canUseNativeProcessWatcher: () => useNative,
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => nativeApps,
      pollNativeOpenFilesAsLsofF: async (pids) => {
        nativeOpenCalls += 1;
        return `p${pids[0]}\ntREG\nn${targetFile}`;
      },
    },
    execFileAsync: async (bin) => {
      if (bin === '/usr/sbin/lsof') return { stdout: 'p10\n' };
      if (bin === '/bin/ps') return { stdout: psStdout };
      return { stdout: '' };
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('NON_EDITOR_BACKGROUND_AGENT_PROCESS_PATTERNS', ']);'),
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('isEligibleDesignAppProcessCommand'),
    extractTopLevelFunction('isFileOpenByDesignApp'),
  ].join('\n'), context);

  // Native: only figma_agent running -> returns false without scanning open files
  assert.equal(await context.isFileOpenByDesignApp(targetFile), false);
  assert.equal(nativeOpenCalls, 0);

  // Native: real Figma editor with FigmaAgent in CLI args -> returns true
  nativeApps = {
    pids: [10, 11],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, '/Applications/Figma.app/Contents/MacOS/Figma --open /tmp/FigmaAgent Project.fig'],
    ]),
  };
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
  assert.equal(nativeOpenCalls, 1);

  // Legacy /bin/ps: only figma_agent holds file -> returns false
  useNative = false;
  assert.equal(await context.isFileOpenByDesignApp(targetFile), false);

  // Legacy /bin/ps: real Figma under parent folder "FigmaAgent Beta" holds file -> returns true
  psStdout = '10 /Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma\n';
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
});

// ---------------------------------------------------------------------------
// 2. Pre-PR coverage & recovery parity regressions (Astra B1-B4, Opus NB #1-#5)
// ---------------------------------------------------------------------------

function createFullLsofHarness() {
  let currentNativeApps = { pids: [], pidToCmd: new Map() };
  let nativeOpenResponder = async () => ({ files: [], complete: true, failedPids: [], pidErrors: {} });
  const project = { id: 'proj-1', status: 'watching', files: [], pendingFiles: [] };
  const openFilesCalls = [];
  const scanOnOpenCalls = [];
  const stagedFiles = [];

  const context = {
    path,
    os: { homedir: () => HOME },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Set, Map, Array, String, Number, Date, Promise, Error, parseInt, Object, JSON,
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
    getExactAppFamilyMarker: family => family,
    isIllustratorScopedFileAllowed: () => true,
    runScanOnOpen: async (_projectId, filePath) => { scanOnOpenCalls.push(filePath); return null; },
    refreshWorkingSourceLocators: async () => {},
    createIllustratorProjectFilePathSnapshot: files => ({ paths: files.map(f => f.path).filter(Boolean) }),
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    normalizeTrackedFilePath: p => (typeof p === 'string' ? p : ''),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    getKnownPackageOutputPaths: () => new Set(),
    stageLiveObservedFile: (proj, entry) => {
      stagedFiles.push(entry.path);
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
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => ({
        pids: [...currentNativeApps.pids],
        pidToCmd: new Map(currentNativeApps.pidToCmd),
      }),
      pollNativeOpenFilesPartial: (validPids, timeoutMs, options) => {
        openFilesCalls.push({ pids: [...validPids], options: { ...options } });
        return bridge.pollNativeOpenFilesPartial(validPids, timeoutMs, {
          ...options,
          client: { openFiles: (pids, ext, t, opts) => nativeOpenResponder(pids, ext, t, opts) },
        });
      },
      getLsofReportedPids: bridge.getLsofReportedPids,
    },
    execFile: (_file, _args, _opts, cb) => queueMicrotask(() => cb(null, '')),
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
    extractTopLevelFunction('isEligibleDesignAppProcessCommand'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
    extractTopLevelFunction('isAllowedLsofPathForApp'),
    extractTopLevelFunction('getRunningDesignAppPids'),
    extractTopLevelFunction('pollLsofForProjectCore'),
  ].join('\n'), context);

  return {
    context,
    openFilesCalls,
    scanOnOpenCalls,
    stagedFiles,
    setNativeApps: entries => {
      currentNativeApps = {
        pids: entries.map(e => e.pid),
        pidToCmd: new Map(entries.map(e => [e.pid, e.cmd])),
      };
    },
    setOpenResponder: fn => { nativeOpenResponder = fn; },
    poll: () => new Promise(resolve => context.pollLsofForProjectCore('proj-1', 1, resolve, null)),
  };
}

test('pollLsofForProjectCore skips openFiles and marks designAppRunningCache=false when only figma_agent is running', async () => {
  const h = createFullLsofHarness();
  h.setNativeApps([{ pid: 10, cmd: FIGMA_AGENT_REAL_CMD }]);
  await h.poll();
  assert.equal(h.context.designAppRunningCache.get('proj-1'), false);
  assert.equal(h.openFilesCalls.length, 0);
});

test('full 3s open_files inventory preserves VM-only->FD->close/reopen, multi-PID VM handoff, and short-lived VM-only capture (Astra B1-B3 parity)', async () => {
  const h = createFullLsofHarness();
  const docA = `${HOME}/Desktop/doc-a.psd`;
  const docB = `${HOME}/Desktop/doc-b.psd`;
  const docShortVm = `${HOME}/Desktop/short-vm.psd`;
  h.setNativeApps([{ pid: 100, cmd: PS_CMD }, { pid: 200, cmd: FIGMA_CMD }]);

  let currentFiles = [{ pid: 100, path: docA }];
  h.setOpenResponder(async (pids) => ({
    files: currentFiles.filter(f => pids.includes(f.pid)),
    complete: true,
    failedPids: [],
    pidErrors: {},
  }));

  // Tick 0s: docA open on PID 100
  await h.poll();
  assert.equal(h.openFilesCalls.at(-1).options.includeVmRegions, undefined);
  assert.deepEqual(h.scanOnOpenCalls, [docA]);

  // Tick 3s: PID 100 closes docA while already-running PID 200 holds docA via VM mapping;
  // PID 100 also opens short-lived docB and PID 200 maps short-lived docShortVm.
  currentFiles = [
    { pid: 200, path: docA },
    { pid: 100, path: docB },
    { pid: 200, path: docShortVm },
  ];
  await h.poll();
  // docA must NOT false-close; both docB and docShortVm are scanned and staged immediately.
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm]);
  assert.deepEqual([...h.context.designFilePids.get('proj-1').get(docA)], [200]);

  // Tick 6s: docShortVm unmapped and docA closed on PID 200 -> both close scans fire cleanly.
  currentFiles = [{ pid: 100, path: docB }];
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm, docA, docShortVm]);

  // Tick 9s: docA reopened on PID 100 -> reopen scan fires cleanly.
  currentFiles = [{ pid: 100, path: docB }, { pid: 100, path: docA }];
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm, docA, docShortVm, docA]);
});

test('Spotlight pollLastUsedForProjectCore retains 10s coverage for deeply nested files and uninterrupted recovery across wake/rescan/Package (Astra B4 parity)', async () => {
  const deepFile = `${HOME}/Desktop/Client/2026/Q4/Assets/Hero/logo.png`;
  let mdfindCalls = 0;
  let now = 1_700_000_000_000;
  let mdfindReturn = [deepFile];
  const staged = [];
  const project = { id: 'proj-1', status: 'watching', watchStartedAt: now - 60_000, files: [], pendingFiles: [] };

  const context = {
    path,
    os: { homedir: () => HOME },
    fs: { existsSync: () => true },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Set, Map, Array, String, Number, Promise, Error, Object, Buffer,
    Date: class extends Date { static now() { return now; } },
    acceptedSourceWatchSubscriptions: new Map([
      ['proj-1', { activationToken: 1, nativeEvents: true, roots: [`${HOME}/Desktop`.toLowerCase()] }],
    ]),
    designAppRunningCache: new Map([['proj-1', true]]),
    isActiveWatchingProject: () => true,
    captureAccountCurrent: () => () => true,
    getBackgroundPollingWakeEpoch: () => 1,
    isBackgroundPollingSuspended: () => false,
    isDesignAppEligibilityPendingWake: () => false,
    consumePendingWakeCatchUp: () => false,
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    store: { getWatcherPathIndex: () => null },
    getProjectByIdFast: () => project,
    appendICloudWorkspaceScanDirs: base => [...base],
    normalizeTrackedFilePath: p => String(p || '').toLowerCase(),
    getKnownPackageOutputPaths: () => new Set(),
    isAutoCaptureExcludedPath: () => false,
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path.toLowerCase())),
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add' },
    OBSERVER_KINDS: { SPOTLIGHT_LAST_USED: 'spotlight-last-used' },
    stageLiveObservedFile: (proj, f) => {
      staged.push(f.path);
      proj.files.push(f);
      return { changed: true, decision: 'direct-add' };
    },
    deduplicateFiles: files => files,
    recordSessionObservedFile: () => {},
    mutateProject: (_id, fn) => fn(project),
    sendProjectFileStateToRenderer: () => {},
    execFileAsync: async (cmd) => {
      assert.equal(cmd, '/usr/bin/mdfind');
      mdfindCalls += 1;
      return { stdout: Buffer.from(mdfindReturn.join('\0')) };
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_IMAGE_EXTENSIONS', ']);'),
    extractTopLevelFunction('pollLastUsedForProjectCore'),
  ].join('\n'), context);

  // Tick 0s: discovers deeply nested file (>3 folders below Desktop)
  await context.pollLastUsedForProjectCore('proj-1', 1, 1, () => true);
  assert.equal(mdfindCalls, 1);
  assert.deepEqual(staged, [deepFile]);

  // Tick +10s: NOT suppressed by any 60s cooldown even though nativeEvents is true
  now += 10_000;
  mdfindReturn = [];
  await context.pollLastUsedForProjectCore('proj-1', 1, 1, () => true);
  assert.equal(mdfindCalls, 2);
});

test('WatchOps.swift and FsEventsOps.swift preserve unconditional VM scans and 50 ms latency within the 100 ms settle window', () => {
  assert.equal(/includeVmRegions/.test(WATCH_OPS_SWIFT), false);
  assert.match(WATCH_OPS_SWIFT, /PROC_PIDREGIONPATHINFO/);
  assert.match(FSEVENTS_SWIFT, /streamLatencySeconds: CFTimeInterval = 0\.05\n/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagNoDefer/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagWatchRoot/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagIgnoreSelf/);
});
