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

function extractBetween(startMarker, endMarker) {
  const start = MAIN_SOURCE.indexOf(startMarker);
  assert.ok(start >= 0, `Could not find start marker: ${startMarker}`);
  const end = MAIN_SOURCE.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `Could not find end marker: ${endMarker}`);
  return MAIN_SOURCE.slice(start, end);
}

function processEligibilityDefinitions() {
  return [
    extractTopLevelConst('DESIGN_APP_PROCESS_IDENTITIES', ']);'),
    extractTopLevelConst('DESIGN_APP_PROCESS_KEYWORDS', ');'),
    extractTopLevelConst('FIGMA_AGENT_EXACT_EXECUTABLE_PATH_RE', ';'),
    extractTopLevelConst('FIGMA_AGENT_COMMAND_LINE_PATTERNS', ']);'),
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('isEligibleDesignAppProcessCommand'),
    extractTopLevelFunction('filterEligibleNativeRunningApps'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
  ].join('\n');
}

const HOME = '/Users/synthetic-designer';
const PS_CMD = '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app/Contents/MacOS/Adobe Photoshop 2026';
const FIGMA_CMD = '/Applications/Figma.app/Contents/MacOS/Figma';
const FIGMA_HELPER_CMD = '/Applications/Figma.app/Contents/Frameworks/Figma Helper (Renderer).app/Contents/MacOS/Figma Helper (Renderer)';
const FIGMA_AGENT_REAL_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_AGENT_SPACED_USER_CMD = '/Users/Jane Doe/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/FigmaAgent';
const FIGMA_AGENT_ROOT_CMD = '/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_AGENT_ROOT_LEGACY_CMD = '/FigmaAgent.app/Contents/MacOS/FigmaAgent';
const FIGMA_AGENT_BUNDLED_CMD = '/Applications/Figma.app/Contents/Resources/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_AGENT_HELPER_CMD = '/Applications/FigmaAgent.app/Contents/MacOS/FigmaAgent Helper';
const FIGMA_DAEMON_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaDaemon.app/Contents/MacOS/FigmaDaemon';
const FIGMA_DAEMON_EQ_ARG_CMD = '/usr/local/bin/FigmaDaemon --agent=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_NODE_EQ_ARG_CMD = '/opt/Figma/figma-node --agent=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const SKETCH_EQ_ARG_CMD = '/usr/local/bin/Sketch --open=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const SKETCH_REL_ARG_CMD = '/usr/local/bin/Sketch rel/FigmaAgent.app/Contents/MacOS/figma_agent';

// ---------------------------------------------------------------------------
// 1. Confirmed FigmaAgent exclusion — exact executable path vs /bin/ps line
//    (Site 1: getDesignAppProcessIdentity + B1 edge cases)
// ---------------------------------------------------------------------------

test('exact executable paths vs flattened /bin/ps command lines: B1 reproductions, root bundle, FigmaAgent Helper, and conservative handling', () => {
  const context = { Object, Map, Array };
  vm.createContext(context);
  vm.runInContext(processEligibilityDefinitions(), context);

  // Native proc_pidpath (exactExecutablePath: true): exact executable path only
  const exactExclude = [
    FIGMA_AGENT_ROOT_CMD,
    FIGMA_AGENT_ROOT_LEGACY_CMD,
    FIGMA_AGENT_REAL_CMD,
    FIGMA_AGENT_SPACED_USER_CMD,
    '/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent',
    FIGMA_AGENT_BUNDLED_CMD,
  ];
  for (const cmd of exactExclude) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd, { exactExecutablePath: true }), true, `exact must exclude: ${cmd}`);
    assert.equal(context.getDesignAppProcessIdentity(cmd, { exactExecutablePath: true }), null, `exact identity must be null: ${cmd}`);
  }

  const exactKeep = [
    FIGMA_AGENT_HELPER_CMD,
    '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent Helper',
    `${FIGMA_AGENT_REAL_CMD} `,
    `${FIGMA_AGENT_REAL_CMD} --port 44950`,
    FIGMA_CMD,
    FIGMA_HELPER_CMD,
    FIGMA_DAEMON_CMD,
    '/Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma',
    '/Applications/FigmaAgent.app/Contents/MacOS/Figma',
    '/Users/synthetic-designer/Library/Application Support/Figma/MyFigmaAgent.app/Contents/MacOS/figma_agent',
    '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent_wrapper',
  ];
  for (const cmd of exactKeep) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd, { exactExecutablePath: true }), false, `exact must keep: ${cmd}`);
    assert.ok(context.getDesignAppProcessIdentity(cmd, { exactExecutablePath: true }), `exact identity must resolve: ${cmd}`);
  }

  // Flattened /bin/ps command line (exactExecutablePath: false)
  const psExclude = [
    FIGMA_AGENT_ROOT_CMD,
    `${FIGMA_AGENT_ROOT_CMD} --port 44950`,
    FIGMA_AGENT_ROOT_LEGACY_CMD,
    FIGMA_AGENT_REAL_CMD,
    `${FIGMA_AGENT_REAL_CMD} --port 44950`,
    '/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent',
    FIGMA_AGENT_BUNDLED_CMD,
    'figma_agent',
    'figma_agent --port 44950',
    'FigmaAgent',
    'FigmaAgent -v',
  ];
  for (const cmd of psExclude) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd, { exactExecutablePath: false }), true, `ps must exclude: ${cmd}`);
    assert.equal(context.isEligibleDesignAppProcessCommand(cmd, context.DESIGN_APP_PROCESS_KEYWORDS, { exactExecutablePath: false }), false);
    assert.equal(context.getDesignAppProcessIdentity(cmd), null, `ps identity must be null: ${cmd}`);
  }

  // Every Astra B1 reproduction + ambiguous /bin/ps command lines MUST be kept
  const psKeep = [
    FIGMA_DAEMON_EQ_ARG_CMD,
    FIGMA_NODE_EQ_ARG_CMD,
    SKETCH_EQ_ARG_CMD,
    SKETCH_REL_ARG_CMD,
    FIGMA_AGENT_HELPER_CMD,
    'FigmaAgent Helper',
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
    // Ambiguous space in /Users/<name> on flattened /bin/ps is preserved conservatively
    FIGMA_AGENT_SPACED_USER_CMD,
    '/Users/synthetic-designer/Library/Application Support/Figma/MyFigmaAgent.app/Contents/MacOS/figma_agent',
    '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent_wrapper',
  ];
  for (const cmd of psKeep) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd, { exactExecutablePath: false }), false, `ps must keep: ${cmd}`);
    assert.equal(context.isEligibleDesignAppProcessCommand(cmd, context.DESIGN_APP_PROCESS_KEYWORDS, { exactExecutablePath: false }), true, `ps must remain eligible: ${cmd}`);
    assert.ok(context.getDesignAppProcessIdentity(cmd), `ps identity must resolve: ${cmd}`);
  }

  assert.equal(context.isExcludedBackgroundAgentProcessCommand(`/usr/bin/open ${FIGMA_AGENT_REAL_CMD}`), false);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand('/opt/Figma/figma-node'), false);
});

// ---------------------------------------------------------------------------
// 2. Site 2: getRunningDesignAppPids (native + /bin/ps + malformed fallback)
// ---------------------------------------------------------------------------

test('Site 2 (getRunningDesignAppPids): handles root bundle, FigmaAgent Helper, = args, and malformed native fallback', async () => {
  let nativeResult = {
    pids: [10, 11, 12, 13, 14, 15, 16],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_SPACED_USER_CMD],
      [13, FIGMA_AGENT_HELPER_CMD],
      [14, FIGMA_CMD],
      [15, FIGMA_DAEMON_CMD],
      [16, '/Applications/FigmaAgent Beta/Figma.app/Contents/MacOS/Figma'],
    ]),
  };
  let useNative = true;
  let psStdout = [
    `10 ${FIGMA_AGENT_REAL_CMD} --port 44950`,
    `11 ${FIGMA_AGENT_ROOT_CMD}`,
    '12 figma_agent',
    `13 ${FIGMA_AGENT_HELPER_CMD}`,
    `14 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `15 ${FIGMA_NODE_EQ_ARG_CMD}`,
    `16 ${SKETCH_EQ_ARG_CMD}`,
    `17 ${SKETCH_REL_ARG_CMD}`,
    `18 ${FIGMA_CMD}`,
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
    processEligibilityDefinitions(),
    extractTopLevelFunction('getRunningDesignAppPids'),
  ].join('\n'), context);

  const query = () => new Promise(resolve => context.getRunningDesignAppPids((pids, pidToCmd) => resolve({ pids, pidToCmd })));

  // Native: excludes 10, 11 (root bundle), 12 (spaced user path); keeps 13 (FigmaAgent Helper) + 14-16
  const nativeMixed = await query();
  assert.deepEqual([...nativeMixed.pids], [13, 14, 15, 16]);

  // Native with only confirmed FigmaAgent variants -> empty
  nativeResult = { pids: [10, 11], pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD], [11, FIGMA_AGENT_ROOT_CMD]]) };
  const nativeAgentOnly = await query();
  assert.deepEqual([...nativeAgentOnly.pids], []);

  // Malformed native result (missing pids array) falls back to /bin/ps rather than reporting empty
  nativeResult = { pids: null, pidToCmd: new Map() };
  const fallbackFromMalformed = await query();
  assert.deepEqual([...fallbackFromMalformed.pids], [13, 14, 15, 16, 17, 18]);

  // Legacy /bin/ps: excludes 10, 11, 12; keeps 13 (FigmaAgent Helper), 14-17 (= and rel args), 18 (Figma)
  useNative = false;
  const psMixed = await query();
  assert.deepEqual([...psMixed.pids], [13, 14, 15, 16, 17, 18]);

  psStdout = `10 ${FIGMA_AGENT_REAL_CMD}\n11 ${FIGMA_AGENT_ROOT_CMD}\n12 figma_agent\n`;
  const psAgentOnly = await query();
  assert.deepEqual([...psAgentOnly.pids], []);
});

// ---------------------------------------------------------------------------
// 3. Site 3: isFileOpenByDesignApp (native + /bin/ps)
// ---------------------------------------------------------------------------

test('Site 3 (isFileOpenByDesignApp): excludes root/standard figma_agent while keeping FigmaAgent Helper and = arg editors', async () => {
  const targetFile = `${HOME}/Desktop/design.fig`;
  let useNative = true;
  let nativeApps = {
    pids: [10, 11],
    pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD], [11, FIGMA_AGENT_ROOT_CMD]]),
  };
  let nativeOpenCalls = 0;
  let psStdout = `10 ${FIGMA_AGENT_ROOT_CMD}\n`;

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
    processEligibilityDefinitions(),
    extractTopLevelFunction('isFileOpenByDesignApp'),
  ].join('\n'), context);

  // Native: only standard + root figma_agent -> false, zero openFiles calls
  assert.equal(await context.isFileOpenByDesignApp(targetFile), false);
  assert.equal(nativeOpenCalls, 0);

  // Native: FigmaAgent Helper stays eligible -> true
  nativeApps = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_HELPER_CMD]]) };
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
  assert.equal(nativeOpenCalls, 1);

  // /bin/ps: root figma_agent -> false
  useNative = false;
  assert.equal(await context.isFileOpenByDesignApp(targetFile), false);

  // /bin/ps: Sketch with = arg containing FigmaAgent path -> true
  psStdout = `10 ${SKETCH_EQ_ARG_CMD}\n`;
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);

  // /bin/ps: FigmaAgent Helper -> true
  psStdout = `10 ${FIGMA_AGENT_HELPER_CMD}\n`;
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
});

// ---------------------------------------------------------------------------
// 4. Site 4: startWatching initial open-file snapshot (native + /bin/ps)
// ---------------------------------------------------------------------------

test('Site 4 (startWatching initial scan): excludes root/standard figma_agent and preserves FigmaAgent Helper and = arg editors', async () => {
  const snippet = extractBetween(
    '      // Native libproc inventory first (shared 500 ms snapshot); /bin/ps otherwise.',
    '    if (pids.length > 0) {'
  );
  let useNative = true;
  let nativeApps = null;
  let psOut = '';

  const context = {
    Object, Set, Map, Array, String, Number, parseInt,
    canUseNativeProcessWatcher: () => useNative,
    canUseHardenedProcessFallback: () => true,
    getFreshActiveWatchingProject: () => ({ id: 'proj-1' }),
    initialWatcherOperation: { current: () => true },
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => nativeApps,
    },
    execFileAsync: async () => ({ stdout: psOut }),
  };
  vm.createContext(context);
  vm.runInContext([
    processEligibilityDefinitions(),
    `async function runInitialSnapshotDiscovery(projectId, activationToken) {\n${snippet}\nreturn { pids, pidToCmd };\n}`,
  ].join('\n'), context);

  // Native path: excludes 10 & 11 (real + root figma_agent), keeps 12 (FigmaAgent Helper) & 13 (Figma)
  nativeApps = {
    pids: [10, 11, 12, 13],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_HELPER_CMD],
      [13, FIGMA_CMD],
    ]),
  };
  const nativeRes = await context.runInitialSnapshotDiscovery('proj-1', 1);
  assert.deepEqual([...nativeRes.pids], [12, 13]);

  // /bin/ps fallback: excludes 10 & 11, keeps 12 (FigmaAgent Helper), 13-15 (= args), 16 (rel arg)
  useNative = false;
  psOut = [
    `10 ${FIGMA_AGENT_REAL_CMD}`,
    `11 ${FIGMA_AGENT_ROOT_CMD}`,
    `12 ${FIGMA_AGENT_HELPER_CMD}`,
    `13 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `14 ${FIGMA_NODE_EQ_ARG_CMD}`,
    `15 ${SKETCH_EQ_ARG_CMD}`,
    `16 ${SKETCH_REL_ARG_CMD}`,
  ].join('\n');
  const psRes = await context.runInitialSnapshotDiscovery('proj-1', 1);
  assert.deepEqual([...psRes.pids], [12, 13, 14, 15, 16]);
});

// ---------------------------------------------------------------------------
// 5. Site 5: projects:pre-package-scan getInScanRunningApps (native + /bin/ps)
// ---------------------------------------------------------------------------

test('Site 5 (pre-package-scan getInScanRunningApps): excludes root/standard figma_agent and keeps FigmaAgent Helper and = arg editors', async () => {
  const snippet = extractBetween(
    '  const getInScanRunningApps = async (keywords =',
    '  const rememberInScanFileEntry ='
  );
  let useNative = true;
  let nativeApps = null;
  let psOut = '';

  const context = {
    Object, Set, Map, Array, String, Number, parseInt,
    canUseNativeProcessWatcher: () => useNative,
    canUseHardenedProcessFallback: () => true,
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => nativeApps,
    },
    execFileAsync: async () => ({ stdout: psOut }),
    execAsync: async () => ({ stdout: psOut }),
  };
  vm.createContext(context);
  vm.runInContext([
    processEligibilityDefinitions(),
    snippet,
    'globalThis.getInScanRunningApps = getInScanRunningApps;',
  ].join('\n'), context);

  // Native: excludes 10 (real figma_agent) and 11 (root figma_agent), keeps 12 (FigmaAgent Helper) & 13 (Figma)
  nativeApps = {
    pids: [10, 11, 12, 13],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_HELPER_CMD],
      [13, FIGMA_CMD],
    ]),
  };
  const nativeRows = await context.getInScanRunningApps();
  assert.deepEqual(Array.from(nativeRows, r => r.pid), ['12', '13']);

  // /bin/ps fallback: excludes 10 & 11, keeps 12 (FigmaAgent Helper), 13 (FigmaDaemon = arg), 14 (figma-node = arg), 15 (Sketch = arg)
  useNative = false;
  psOut = [
    `10 ${FIGMA_AGENT_REAL_CMD} --port 44950`,
    `11 ${FIGMA_AGENT_ROOT_CMD}`,
    `12 ${FIGMA_AGENT_HELPER_CMD}`,
    `13 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `14 ${FIGMA_NODE_EQ_ARG_CMD}`,
    `15 ${SKETCH_EQ_ARG_CMD}`,
  ].join('\n');
  const psRows = await context.getInScanRunningApps();
  assert.deepEqual(Array.from(psRows, r => r.pid), ['12', '13', '14', '15']);
});

// ---------------------------------------------------------------------------
// 6. Isolated JS polling & Swift source parity checks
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
    extractTopLevelConst('PRESENTATION_PROCESS_APP_FAMILIES', ']);'),
    extractTopLevelConst('getNativeOpenFileExtensions', '])];'),
    processEligibilityDefinitions(),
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

test('pollLsofForProjectCore skips openFiles and marks designAppRunningCache=false when only confirmed figma_agent variants are running', async () => {
  const h = createFullLsofHarness();
  h.setNativeApps([
    { pid: 10, cmd: FIGMA_AGENT_REAL_CMD },
    { pid: 11, cmd: FIGMA_AGENT_ROOT_CMD },
  ]);
  await h.poll();
  assert.equal(h.context.designAppRunningCache.get('proj-1'), false);
  assert.equal(h.openFilesCalls.length, 0);
});

test('pollLsofForProjectCore simulated inventory sequence preserves open, multi-PID handoff, close, and reopen scans without VM-tiering options', async () => {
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

  await h.poll();
  assert.equal(h.openFilesCalls.at(-1).options.includeVmRegions, undefined);
  assert.deepEqual(h.scanOnOpenCalls, [docA]);

  currentFiles = [
    { pid: 200, path: docA },
    { pid: 100, path: docB },
    { pid: 200, path: docShortVm },
  ];
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm]);
  assert.deepEqual([...h.context.designFilePids.get('proj-1').get(docA)], [200]);

  currentFiles = [{ pid: 100, path: docB }];
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm, docA, docShortVm]);

  currentFiles = [{ pid: 100, path: docB }, { pid: 100, path: docA }];
  await h.poll();
  assert.deepEqual(h.scanOnOpenCalls, [docA, docB, docShortVm, docA, docShortVm, docA]);
});

test('pollLastUsedForProjectCore runs consecutive mdfind queries without cooldown when nativeEvents is true, including deeply nested paths', async () => {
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

  await context.pollLastUsedForProjectCore('proj-1', 1, 1, () => true);
  assert.equal(mdfindCalls, 1);
  assert.deepEqual(staged, [deepFile]);

  now += 10_000;
  mdfindReturn = [];
  await context.pollLastUsedForProjectCore('proj-1', 1, 1, () => true);
  assert.equal(mdfindCalls, 2);
});

test('WatchOps.swift and FsEventsOps.swift keep unconditional VM-region scans and 50 ms FSEvents latency', () => {
  assert.equal(/includeVmRegions/.test(WATCH_OPS_SWIFT), false);
  assert.match(WATCH_OPS_SWIFT, /PROC_PIDREGIONPATHINFO/);
  assert.match(FSEVENTS_SWIFT, /streamLatencySeconds: CFTimeInterval = 0\.05\n/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagNoDefer/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagWatchRoot/);
  assert.match(FSEVENTS_SWIFT, /kFSEventStreamCreateFlagIgnoreSelf/);
});
