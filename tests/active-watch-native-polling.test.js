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
    extractTopLevelFunction('isExcludedBackgroundAgentProcessCommand'),
    extractTopLevelFunction('filterEligibleNativeRunningApps'),
    extractTopLevelConst('PRESENTATION_PROCESS_APP_FAMILIES', ']);'),
    extractTopLevelFunction('getDesignAppProcessIdentity'),
    extractTopLevelFunction('isAllowedLsofPathForApp'),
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
const FIGMA_AGENT_HYPHEN_HELPER_CMD = '/Applications/FigmaAgent.app/Contents/MacOS/FigmaAgent - Helper';
const FIGMA_AGENT_HYPHEN_PARENT_CMD = 'FigmaAgent - Backup/Figma.app/Contents/MacOS/Figma';
const FIGMA_AGENT_TRAILING_SPACE_CMD = `${FIGMA_AGENT_REAL_CMD} `;
const FIGMA_DAEMON_CMD = '/Users/synthetic-designer/Library/Application Support/Figma/FigmaDaemon.app/Contents/MacOS/FigmaDaemon';
const FIGMA_DAEMON_EQ_ARG_CMD = '/usr/local/bin/FigmaDaemon --agent=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const FIGMA_NODE_EQ_ARG_CMD = '/opt/Figma/figma-node --agent=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const SKETCH_EQ_ARG_CMD = '/usr/local/bin/Sketch --open=/Applications/FigmaAgent.app/Contents/MacOS/figma_agent';
const SKETCH_REL_ARG_CMD = '/usr/local/bin/Sketch rel/FigmaAgent.app/Contents/MacOS/figma_agent';

// ---------------------------------------------------------------------------
// 1. Native-only FigmaAgent exclusion & flattened /bin/ps preservation
//    (Site 1: isExcludedBackgroundAgentProcessCommand & getDesignAppProcessIdentity)
// ---------------------------------------------------------------------------

test('native exactExecutablePath excludes confirmed FigmaAgent only; flattened /bin/ps rows are never excluded', () => {
  const context = { Object, Set, Map, Array };
  vm.createContext(context);
  vm.runInContext(processEligibilityDefinitions(), context);

  // Verified native proc_pidpath (exactExecutablePath: true): exclude exact confirmed binaries only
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

  // Verified native proc_pidpath: distinct executables (including hyphenated names & trailing spaces) stay eligible as figma
  const exactKeep = [
    FIGMA_AGENT_HELPER_CMD,
    FIGMA_AGENT_HYPHEN_HELPER_CMD,
    `/${FIGMA_AGENT_HYPHEN_PARENT_CMD}`,
    '/Users/synthetic-designer/Library/Application Support/Figma/FigmaAgent.app/Contents/MacOS/figma_agent Helper',
    FIGMA_AGENT_TRAILING_SPACE_CMD,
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
    const identity = context.getDesignAppProcessIdentity(cmd, { exactExecutablePath: true });
    assert.equal(identity?.appFamily, 'figma', `exact identity must classify as figma: ${cmd}`);
  }

  // Flattened /bin/ps rows (exactExecutablePath: false or omitted): NEVER excluded
  const psAllPreserved = [
    FIGMA_AGENT_HYPHEN_HELPER_CMD,
    FIGMA_AGENT_HYPHEN_PARENT_CMD,
    FIGMA_AGENT_TRAILING_SPACE_CMD,
    FIGMA_AGENT_HELPER_CMD,
    FIGMA_DAEMON_EQ_ARG_CMD,
    FIGMA_NODE_EQ_ARG_CMD,
    SKETCH_EQ_ARG_CMD,
    SKETCH_REL_ARG_CMD,
    FIGMA_CMD,
    FIGMA_HELPER_CMD,
    FIGMA_DAEMON_CMD,
    FIGMA_AGENT_REAL_CMD,
    `${FIGMA_AGENT_REAL_CMD} --port 44950`,
    FIGMA_AGENT_ROOT_CMD,
    FIGMA_AGENT_ROOT_LEGACY_CMD,
    FIGMA_AGENT_SPACED_USER_CMD,
    'FigmaAgent',
    'FigmaAgent -v',
  ];
  for (const cmd of psAllPreserved) {
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd, { exactExecutablePath: false }), false, `ps must never exclude: ${cmd}`);
    assert.equal(context.isExcludedBackgroundAgentProcessCommand(cmd), false, `default must never exclude: ${cmd}`);
    assert.ok(context.getDesignAppProcessIdentity(cmd), `ps identity must remain intact: ${cmd}`);
  }
  assert.equal(context.isExcludedBackgroundAgentProcessCommand('figma_agent', { exactExecutablePath: false }), false);
  assert.equal(context.isExcludedBackgroundAgentProcessCommand('figma_agent --port 44950'), false);
});

// ---------------------------------------------------------------------------
// 2. Site 2: getRunningDesignAppPids (native exclusion + provenance + /bin/ps parity)
// ---------------------------------------------------------------------------

test('Site 2 (getRunningDesignAppPids): excludes FigmaAgent on native path with provenance and preserves all /bin/ps fallback rows', async () => {
  let nativeResult = {
    pids: [10, 11, 12, 13, 14, 15, 16, 17, 18],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_SPACED_USER_CMD],
      [13, FIGMA_AGENT_HELPER_CMD],
      [14, FIGMA_AGENT_HYPHEN_HELPER_CMD],
      [15, FIGMA_AGENT_TRAILING_SPACE_CMD],
      [16, FIGMA_CMD],
      [17, FIGMA_DAEMON_CMD],
      [18, `/${FIGMA_AGENT_HYPHEN_PARENT_CMD}`],
    ]),
  };
  let useNative = true;
  let psStdout = [
    `10 ${FIGMA_AGENT_REAL_CMD} --port 44950`,
    `11 ${FIGMA_AGENT_ROOT_CMD}`,
    `12 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}`,
    `13 ${FIGMA_AGENT_HYPHEN_PARENT_CMD}`,
    `14 ${FIGMA_AGENT_HELPER_CMD}`,
    `15 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `16 ${FIGMA_NODE_EQ_ARG_CMD}`,
    `17 ${SKETCH_EQ_ARG_CMD}`,
    `18 ${SKETCH_REL_ARG_CMD}`,
    `19 ${FIGMA_CMD}`,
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

  const query = () => new Promise(resolve => context.getRunningDesignAppPids((pids, pidToCmd, meta) => resolve({ pids, pidToCmd, meta })));

  // Native: excludes 10, 11, 12; retains 13-18 including hyphenated & trailing-space executables; passes exactExecutablePath: true
  const nativeMixed = await query();
  assert.deepEqual([...nativeMixed.pids], [13, 14, 15, 16, 17, 18]);
  assert.equal(nativeMixed.meta.exactExecutablePath, true);

  // Native with only confirmed FigmaAgent variants -> empty with exactExecutablePath: true
  nativeResult = { pids: [10, 11], pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD], [11, FIGMA_AGENT_ROOT_CMD]]) };
  const nativeAgentOnly = await query();
  assert.deepEqual([...nativeAgentOnly.pids], []);
  assert.equal(nativeAgentOnly.meta.exactExecutablePath, true);

  // Malformed native result (missing pids array) falls back to /bin/ps with exactExecutablePath: false and preserves every row
  nativeResult = { pids: null, pidToCmd: new Map() };
  const fallbackFromMalformed = await query();
  assert.deepEqual([...fallbackFromMalformed.pids], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(fallbackFromMalformed.meta.exactExecutablePath, false);

  // Legacy /bin/ps: never excludes any design-app row (including B1 hyphenated executable/parent & = args)
  useNative = false;
  const psMixed = await query();
  assert.deepEqual([...psMixed.pids], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(psMixed.meta.exactExecutablePath, false);

  psStdout = `17 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}\n18 ${FIGMA_AGENT_HYPHEN_PARENT_CMD}\n`;
  const psHyphenOnly = await query();
  assert.deepEqual([...psHyphenOnly.pids], [17, 18]);
  assert.equal(psHyphenOnly.meta.exactExecutablePath, false);
});

// ---------------------------------------------------------------------------
// 3. Site 3: isFileOpenByDesignApp (native exclusion + /bin/ps parity)
// ---------------------------------------------------------------------------

test('Site 3 (isFileOpenByDesignApp): excludes confirmed native FigmaAgent while preserving hyphenated native & all /bin/ps rows', async () => {
  const targetFile = `${HOME}/Desktop/design.fig`;
  let useNative = true;
  let nativeApps = {
    pids: [10, 11],
    pidToCmd: new Map([[10, FIGMA_AGENT_REAL_CMD], [11, FIGMA_AGENT_ROOT_CMD]]),
  };
  let nativeOpenCalls = 0;
  let psStdout = `10 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}\n`;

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

  // Native: distinct hyphenated executable stays eligible -> true
  nativeApps = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_HYPHEN_HELPER_CMD]]) };
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
  assert.equal(nativeOpenCalls, 1);

  // Native: trailing-space executable stays eligible -> true
  nativeApps = { pids: [10], pidToCmd: new Map([[10, FIGMA_AGENT_TRAILING_SPACE_CMD]]) };
  assert.equal(await context.isFileOpenByDesignApp(targetFile), true);
  assert.equal(nativeOpenCalls, 2);

  // /bin/ps fallback: NEVER excludes hyphenated executable, hyphenated parent, = args, or flattened agent row
  useNative = false;
  for (const cmd of [
    FIGMA_AGENT_HYPHEN_HELPER_CMD,
    FIGMA_AGENT_HYPHEN_PARENT_CMD,
    SKETCH_EQ_ARG_CMD,
    FIGMA_AGENT_HELPER_CMD,
    FIGMA_AGENT_ROOT_CMD,
  ]) {
    psStdout = `10 ${cmd}\n`;
    assert.equal(await context.isFileOpenByDesignApp(targetFile), true, `ps fallback must keep: ${cmd}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Site 4: startWatching initial open-file snapshot (discovery + B2 identity & provenance)
// ---------------------------------------------------------------------------

test('Site 4 (startWatching initial scan): excludes confirmed native FigmaAgent, preserves /bin/ps rows, and keeps figma identity & provenance for retained native editors', async () => {
  const snippet = extractBetween(
    '      // Native libproc inventory first (shared 500 ms snapshot); /bin/ps otherwise.',
    '        if (snapshotResult) sendProjectFileStateToRenderer(projectId, activationToken);'
  );
  let useNative = true;
  let nativeApps = null;
  let psOut = '';
  let nativeOpenOut = '';
  let lsofExecOut = '';
  const stagedCalls = [];
  const provenanceCalls = [];
  const snapshotDesignFiles = [];
  let project = null;

  const context = {
    path,
    os: { homedir: () => HOME },
    Object, Set, Map, Array, String, Number, parseInt,
    canUseNativeProcessWatcher: () => useNative,
    canUseHardenedProcessFallback: () => true,
    isActiveWatchingProject: () => true,
    getFreshActiveWatchingProject: () => project,
    initialWatcherOperation: { current: () => true },
    getNativeOpenFileExtensions: () => ['.fig'],
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    isExclusionRuleActive: () => false,
    newProjectAtActivation: false,
    deduplicateFiles: files => files,
    sendProjectFileStateToRenderer: () => {},
    LIVE_CAPTURE_STATES: { OBSERVED: 'observed', PENDING: 'pending' },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add', PENDING_CANDIDATE: 'pending-candidate' },
    normalizeTrackedFilePath: p => String(p || ''),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    stageLiveObservedFile: (proj, entry, opts) => {
      stagedCalls.push({ path: entry.path, appFamily: opts.appFamily });
      proj.files.push(entry);
      return { changed: true, decision: 'direct-add' };
    },
    recordLsofAcceptedFileProvenance: (proj, fileEntry, processContext) => {
      provenanceCalls.push({
        path: fileEntry.path,
        pid: processContext.pid,
        command: processContext.command,
        exactExecutablePath: processContext.exactExecutablePath,
      });
      context.recordLsofAppOpenedFile(proj, fileEntry, processContext);
    },
    NODE_TYPES: { APP: 'app', APP_PROCESS: 'app_process', FILE: 'file' },
    OBSERVER_KINDS: { LSOF: 'lsof', PARSER: 'parser' },
    EDGE_TYPES: { APP_OPENED_FILE: 'app_opened_file' },
    CONFIDENCE_BANDS: { CANDIDATE: 'candidate' },
    ensureProjectProvenance: proj => {
      if (!proj.provenance) proj.provenance = { nodes: {}, observations: [], evidence: [] };
      return proj.provenance;
    },
    getProjectProvenanceSessionId: () => 'sess-1',
    createNodeId: (type, fields) => `${type}:${JSON.stringify(fields)}`,
    upsertEvidence: (prov, ev) => {
      const rec = { id: `ev-${prov.evidence.length + 1}`, ...ev };
      prov.evidence.push(rec);
      return rec;
    },
    createDedupeKey: (...parts) => parts.join('|'),
    createObservationRecord: rec => rec,
    createConfidence: (band, reason) => ({ band, reason }),
    appendObservation: (prov, obs) => { prov.observations.push(obs); },
    isScanOnSaveEmbeddedPsdFile: () => false,
    isUnretainedExcludedScanSource: () => false,
    snapshotDesignFiles,
    mutateProject: (_id, fn) => fn(project),
    nativeWatcherBridge: {
      getNativeRunningDesignApps: async () => nativeApps,
      pollNativeOpenFilesPartial: async () => ({ retryPids: [], lsofText: nativeOpenOut }),
    },
    execFileAsync: async (bin) => {
      if (bin === '/bin/ps') return { stdout: psOut };
      if (bin === '/usr/sbin/lsof') return { stdout: lsofExecOut };
      return { stdout: '' };
    },
    execAsync: async () => ({ stdout: lsofExecOut }),
    console: { warn: () => {} },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('SCAN_ON_OPEN_EXTENSIONS', ']);'),
    extractTopLevelConst('DESIGN_FILE_EXTENSIONS', ']);'),
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    processEligibilityDefinitions(),
    extractTopLevelFunction('recordLsofAppOpenedFile'),
    `async function runInitialSnapshot(projectId, activationToken) {
      ${snippet}
        }
      }
      return { pids, pidToCmd, exactExecutablePath };
    }`,
  ].join('\n'), context);

  // Native path: excludes 10 & 11 (real + root figma_agent), keeps 12 (FigmaAgent - Helper) & 13 (trailing-space figma_agent)
  // and preserves appFamily: 'figma' in both stageLiveObservedFile AND recordLsofAppOpenedFile provenance!
  const fileA = `${HOME}/Desktop/brand-a.fig`;
  const fileB = `${HOME}/Desktop/brand-b.fig`;
  project = { id: 'proj-1', files: [], pendingFiles: [] };
  nativeApps = {
    pids: [10, 11, 12, 13],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_HYPHEN_HELPER_CMD],
      [13, FIGMA_AGENT_TRAILING_SPACE_CMD],
    ]),
  };
  nativeOpenOut = [
    'p12', 'tREG', `n${fileA}`,
    'p13', 'tREG', `n${fileB}`,
  ].join('\n');
  const nativeRes = await context.runInitialSnapshot('proj-1', 1);
  assert.deepEqual([...nativeRes.pids], [12, 13]);
  assert.equal(nativeRes.exactExecutablePath, true);
  assert.deepEqual(stagedCalls, [
    { path: fileA, appFamily: 'figma' },
    { path: fileB, appFamily: 'figma' },
  ]);
  assert.deepEqual(provenanceCalls.map(c => ({ pid: c.pid, exactExecutablePath: c.exactExecutablePath })), [
    { pid: 12, exactExecutablePath: true },
    { pid: 13, exactExecutablePath: true },
  ]);
  assert.equal(project.provenance.observations.length, 2);
  assert.deepEqual(project.provenance.observations.map(o => o.observer.appFamily), ['figma', 'figma']);

  // /bin/ps fallback: never excludes any design-app row (including hyphenated executable & parent dir)
  stagedCalls.length = 0;
  provenanceCalls.length = 0;
  project = { id: 'proj-1', files: [], pendingFiles: [] };
  useNative = false;
  psOut = [
    `10 ${FIGMA_AGENT_REAL_CMD}`,
    `12 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}`,
    `13 ${FIGMA_AGENT_HYPHEN_PARENT_CMD}`,
    `14 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `15 ${SKETCH_EQ_ARG_CMD}`,
    `16 ${SKETCH_REL_ARG_CMD}`,
  ].join('\n');
  lsofExecOut = `p12\ntREG\nn${fileA}\np13\ntREG\nn${fileB}\n`;
  const psRes = await context.runInitialSnapshot('proj-1', 1);
  assert.deepEqual([...psRes.pids], [10, 12, 13, 14, 15, 16]);
  assert.equal(psRes.exactExecutablePath, false);
  assert.deepEqual(stagedCalls, [
    { path: fileA, appFamily: 'figma' },
    { path: fileB, appFamily: 'figma' },
  ]);
  assert.equal(project.provenance.observations.length, 2);
  assert.deepEqual(project.provenance.observations.map(o => o.observer.appFamily), ['figma', 'figma']);
});

// ---------------------------------------------------------------------------
// 5. Site 5: projects:pre-package-scan getInScanRunningApps (native exclusion + /bin/ps parity)
// ---------------------------------------------------------------------------

test('Site 5 (pre-package-scan getInScanRunningApps): excludes confirmed native FigmaAgent and preserves hyphenated native & all /bin/ps rows', async () => {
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

  // Native: excludes 10 & 11 (real + root figma_agent), keeps 12 (FigmaAgent - Helper), 13 (trailing space), 14 (Figma)
  nativeApps = {
    pids: [10, 11, 12, 13, 14],
    pidToCmd: new Map([
      [10, FIGMA_AGENT_REAL_CMD],
      [11, FIGMA_AGENT_ROOT_CMD],
      [12, FIGMA_AGENT_HYPHEN_HELPER_CMD],
      [13, FIGMA_AGENT_TRAILING_SPACE_CMD],
      [14, FIGMA_CMD],
    ]),
  };
  const nativeRows = await context.getInScanRunningApps();
  assert.deepEqual(Array.from(nativeRows, r => r.pid), ['12', '13', '14']);

  // /bin/ps fallback: never excludes any row (including B1 hyphenated executable & parent dir)
  useNative = false;
  psOut = [
    `10 ${FIGMA_AGENT_REAL_CMD} --port 44950`,
    `11 ${FIGMA_AGENT_ROOT_CMD}`,
    `12 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}`,
    `13 ${FIGMA_AGENT_HYPHEN_PARENT_CMD}`,
    `14 ${FIGMA_DAEMON_EQ_ARG_CMD}`,
    `15 ${SKETCH_EQ_ARG_CMD}`,
  ].join('\n');
  const psRows = await context.getInScanRunningApps();
  assert.deepEqual(Array.from(psRows, r => r.pid), ['10', '11', '12', '13', '14', '15']);
});

// ---------------------------------------------------------------------------
// 6. Isolated JS polling (B1 + B2 end-to-end staging/provenance) & Swift checks
// ---------------------------------------------------------------------------

function createFullLsofHarness({ useNative = true } = {}) {
  let nativeEnabled = useNative;
  let currentNativeApps = { pids: [], pidToCmd: new Map() };
  let psStdout = '';
  let lsofFallbackStdout = '';
  let nativeOpenResponder = async () => ({ files: [], complete: true, failedPids: [], pidErrors: {} });
  const project = { id: 'proj-1', status: 'watching', files: [], pendingFiles: [] };
  const openFilesCalls = [];
  const scanOnOpenCalls = [];
  const stagedCalls = [];
  const provenanceCalls = [];
  const firstPassScopeCalls = [];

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
    NODE_TYPES: { APP: 'app', APP_PROCESS: 'app_process', FILE: 'file' },
    OBSERVER_KINDS: { LSOF: 'lsof' },
    EDGE_TYPES: { APP_OPENED_FILE: 'app_opened_file' },
    CONFIDENCE_BANDS: { CANDIDATE: 'candidate' },
    store: { hasWorkingSourceLocators: () => false },
    figmaProjectCacheDirPath: id => `${HOME}/.crate/figma-assets/${id}`,
    isDeferredFigmaAssetFile: () => false,
    isActiveWatchingProject: () => true,
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    getFreshActiveWatchingProject: () => project,
    getExactAppFamilyMarker: family => family,
    isIllustratorScopedFileAllowed: (_proj, entry, opts) => {
      firstPassScopeCalls.push({ path: entry.path, appFamily: opts?.appFamily });
      return true;
    },
    runScanOnOpen: async (_projectId, filePath) => { scanOnOpenCalls.push(filePath); return null; },
    refreshWorkingSourceLocators: async () => {},
    createIllustratorProjectFilePathSnapshot: files => ({ paths: files.map(f => f.path).filter(Boolean) }),
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    normalizeTrackedFilePath: p => (typeof p === 'string' ? p : ''),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    getKnownPackageOutputPaths: () => new Set(),
    stageLiveObservedFile: (proj, entry, opts) => {
      stagedCalls.push({ path: entry.path, appFamily: opts?.appFamily });
      proj.files.push(entry);
      return { changed: true, evidenceChanged: false, decision: 'direct-add' };
    },
    ensureProjectProvenance: proj => {
      if (!proj.provenance) proj.provenance = { nodes: {}, observations: [], evidence: [] };
      return proj.provenance;
    },
    getProjectProvenanceSessionId: () => 'sess-1',
    createNodeId: (type, fields) => `${type}:${JSON.stringify(fields)}`,
    upsertEvidence: (prov, ev) => {
      const rec = { id: `ev-${prov.evidence.length + 1}`, ...ev };
      prov.evidence.push(rec);
      return rec;
    },
    createDedupeKey: (...parts) => parts.join('|'),
    createObservationRecord: rec => rec,
    createConfidence: (band, reason) => ({ band, reason }),
    appendObservation: (prov, obs) => { prov.observations.push(obs); },
    recordLsofAcceptedFileProvenance: (proj, fileEntry, processContext) => {
      provenanceCalls.push({
        path: fileEntry.path,
        pid: processContext.pid,
        command: processContext.command,
        exactExecutablePath: processContext.exactExecutablePath,
      });
      context.recordLsofAppOpenedFile(proj, fileEntry, processContext);
    },
    deduplicateFiles: files => files,
    mutateProject: (_id, fn) => fn(project),
    sendProjectFileStateToRenderer: () => {},
    finishLsofPoll: (id, onComplete) => { context.lsofInProgress.delete(id); onComplete(); },
    canUseNativeProcessWatcher: () => nativeEnabled,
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
    execFile: (file, _args, _opts, cb) => queueMicrotask(() => {
      if (file === '/bin/ps') return cb(null, psStdout);
      if (file === '/usr/sbin/lsof') return cb(null, lsofFallbackStdout);
      return cb(null, '');
    }),
    exec: (cmd, _opts, cb) => queueMicrotask(() => {
      if (cmd.startsWith('/bin/ps')) return cb(null, psStdout);
      if (cmd.startsWith('/usr/sbin/lsof')) return cb(null, lsofFallbackStdout);
      return cb(null, '');
    }),
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelConst('SCAN_ON_OPEN_EXTENSIONS', ']);'),
    extractTopLevelConst('DESIGN_FILE_EXTENSIONS', ']);'),
    extractTopLevelConst('PRIMARY_DESIGN_EXTENSIONS', ']);'),
    extractTopLevelConst('LOCAL_ADOBE_CONTINUATION_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_IMAGE_EXTENSIONS', ']);'),
    extractTopLevelConst('LSOF_SKIP_APPS', '];'),
    extractTopLevelConst('getNativeOpenFileExtensions', '])];'),
    processEligibilityDefinitions(),
    extractTopLevelFunction('recordLsofAppOpenedFile'),
    extractTopLevelFunction('getRunningDesignAppPids'),
    extractTopLevelFunction('pollLsofForProjectCore'),
  ].join('\n'), context);

  return {
    context,
    project,
    openFilesCalls,
    scanOnOpenCalls,
    stagedCalls,
    provenanceCalls,
    firstPassScopeCalls,
    setNativeEnabled: val => { nativeEnabled = val; },
    setNativeApps: entries => {
      currentNativeApps = {
        pids: entries.map(e => e.pid),
        pidToCmd: new Map(entries.map(e => [e.pid, e.cmd])),
      };
    },
    setPsStdout: text => { psStdout = text; },
    setLsofFallbackStdout: text => { lsofFallbackStdout = text; },
    setOpenResponder: fn => { nativeOpenResponder = fn; },
    poll: () => new Promise(resolve => context.pollLsofForProjectCore('proj-1', 1, resolve, null)),
  };
}

test('pollLsofForProjectCore skips openFiles and marks designAppRunningCache=false when only confirmed native figma_agent variants are running', async () => {
  const h = createFullLsofHarness();
  h.setNativeApps([
    { pid: 10, cmd: FIGMA_AGENT_REAL_CMD },
    { pid: 11, cmd: FIGMA_AGENT_ROOT_CMD },
  ]);
  await h.poll();
  assert.equal(h.context.designAppRunningCache.get('proj-1'), false);
  assert.equal(h.openFilesCalls.length, 0);
});

test('pollLsofForProjectCore B2 regression: retained native editors (FigmaAgent - Helper & trailing-space path) keep figma appFamily and provenance', async () => {
  const h = createFullLsofHarness({ useNative: true });
  const fileA = `${HOME}/Desktop/screen-a.fig`;
  const fileB = `${HOME}/Desktop/screen-b.fig`;
  h.setNativeApps([
    { pid: 10, cmd: FIGMA_AGENT_REAL_CMD },
    { pid: 17, cmd: FIGMA_AGENT_HYPHEN_HELPER_CMD },
    { pid: 18, cmd: FIGMA_AGENT_TRAILING_SPACE_CMD },
  ]);
  h.setOpenResponder(async (pids) => ({
    files: [
      { pid: 17, path: fileA },
      { pid: 18, path: fileB },
    ].filter(f => pids.includes(f.pid)),
    complete: true,
    failedPids: [],
    pidErrors: {},
  }));

  await h.poll();
  assert.equal(h.context.designAppRunningCache.get('proj-1'), true);
  assert.deepEqual(h.openFilesCalls[0].pids, [17, 18]);
  assert.deepEqual(h.stagedCalls, [
    { path: fileA, appFamily: 'figma' },
    { path: fileB, appFamily: 'figma' },
  ]);
  assert.deepEqual(h.provenanceCalls.map(c => ({ pid: c.pid, exactExecutablePath: c.exactExecutablePath })), [
    { pid: 17, exactExecutablePath: true },
    { pid: 18, exactExecutablePath: true },
  ]);
  assert.equal(h.project.provenance.observations.length, 2);
  assert.deepEqual(h.project.provenance.observations.map(o => o.observer.appFamily), ['figma', 'figma']);
});

test('pollLsofForProjectCore B1 regression: /bin/ps fallback with only hyphenated FigmaAgent executable or parent dir keeps designAppRunningCache=true and stages as figma', async () => {
  const h = createFullLsofHarness({ useNative: false });
  const fileA = `${HOME}/Desktop/deck-a.fig`;
  const fileB = `${HOME}/Desktop/deck-b.fig`;
  h.setPsStdout([
    `17 ${FIGMA_AGENT_HYPHEN_HELPER_CMD}`,
    `18 ${FIGMA_AGENT_HYPHEN_PARENT_CMD}`,
  ].join('\n'));
  h.setLsofFallbackStdout([
    'p17', 'tREG', `n${fileA}`,
    'p18', 'tREG', `n${fileB}`,
  ].join('\n'));

  await h.poll();
  assert.equal(h.context.designAppRunningCache.get('proj-1'), true);
  assert.deepEqual(h.stagedCalls, [
    { path: fileA, appFamily: 'figma' },
    { path: fileB, appFamily: 'figma' },
  ]);
  assert.deepEqual(h.provenanceCalls.map(c => ({ pid: c.pid, exactExecutablePath: c.exactExecutablePath })), [
    { pid: 17, exactExecutablePath: false },
    { pid: 18, exactExecutablePath: false },
  ]);
  assert.equal(h.project.provenance.observations.length, 2);
  assert.deepEqual(h.project.provenance.observations.map(o => o.observer.appFamily), ['figma', 'figma']);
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
