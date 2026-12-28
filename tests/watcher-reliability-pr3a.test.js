'use strict';

// Runs the production watcher handlers, coordinator, save-scan scheduling and
// last-used timer from main.js against a manual clock. The parsers are recorded
// stand-ins: no Electron, chokidar, file system or child process is used, so this
// establishes ordering and lifecycle, not what a parser finds in a real file.
const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const PROJECT = 'synthetic-project';

function between(start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0 && source.indexOf(start, from + 1) < 0, `expected exactly one: ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `missing end marker: ${end}`);
  return source.slice(from, to + end.length);
}
const fn = name => between(`\n${source.includes(`\nasync function ${name}(`) ? 'async ' : ''}function ${name}(`, '\n}\n');
const constant = name => between(`\nconst ${name} = `, ';');

const PRODUCTION = [
  ...['PRIMARY_DESIGN_EXTENSIONS', 'SCAN_ON_OPEN_EXTENSIONS', 'watcherCoordinators', 'watcherStartupTimers',
    'watcherDeferredOperations', 'watcherDeferredTimers', 'BACKGROUND_WATCHER_BUDGET_MS', 'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
    'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT', 'runningSaveScans', 'presentationSaveScans',
    'heldSaveEvents', 'heldSaveRetryTimers', 'HELD_SAVE_RETRY_MS', 'scanOnSaveTimers',
    'scanOnSavePresentationTimers', 'scanOnSaveIllustratorTimers', 'SAVE_SCAN_DEBOUNCE_MS', 'ILLUSTRATOR_SAVE_SCAN_DEBOUNCE_MS',
    'lastUsedPollers', 'LAST_USED_POLL_MS'].map(constant),
  ...['createWatcherCoordinator', 'getWatcherCoordinator', 'activateWatcherCoordinator', 'pauseWatcherCoordinatorForPackage',
    'resumeWatcherCoordinatorAfterPackage', 'cancelWatcherCoordinator', 'flushSaveScansForPackage', 'trackRunningSaveScan',
    'holdSaveEvent', 'scheduleHeldSaveRetry', 'replayHeldSaveEvents', 'clearHeldSaveEvents', 'clearDeferredWatcherOperations', 'deferWatcherOperation',
    'scheduleDeferredWatcherOperation', 'scheduleWatcherStartupTimer', 'runBackgroundWatcherOperation', 'startLastUsedPolling',
    'stopLastUsedPolling', 'scheduleOwnedSaveScan', 'cancelPendingSaveScans', 'scheduleScanOnSaveIllustrator',
    'scheduleScanOnSave', 'scheduleScanOnSavePresentation', 'runPresentationSaveScans', 'stopWatching'].map(fn),
  'function installWatcher(projectId, activationToken, watchPaths) {',
  between('  const watcher = chokidar.watch(watchPaths, {', '  watchers.set(projectId, watcher);\n'),
  '}',
].join('\n');

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

function createClock() {
  let now = 1_000_000, sequence = 0;
  const timers = new Map();
  const add = (callback, delay, every) => {
    const id = ++sequence;
    timers.set(id, { id, callback, at: now + Math.max(0, Number(delay) || 0), every });
    return id;
  };
  return {
    now: () => now,
    size: () => timers.size,
    setTimeout: (callback, delay) => add(callback, delay, null),
    setInterval: (callback, delay) => add(callback, delay, delay),
    clear: id => { timers.delete(id); },
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const next = [...timers.values()].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        now = next.at;
        if (next.every === null) timers.delete(next.id); else next.at += next.every;
        next.callback();
        await settle();
      }
      now = end;
    },
  };
}

function fixture({ accepted = [], scanOnOpen = null, admitNew = true } = {}) {
  const clock = createClock();
  const state = { active: true, scopeRevision: 0, accepted: new Set(accepted), session: () => admitNew, running: 0, overlapped: false };
  const scans = [], logs = [], polls = [], handlers = {}, gates = [];
  const started = clock.now();
  // Records one parser run. A queued gate holds the next run open.
  const scan = (kind, result = () => undefined) => async (_projectId, filePath, _token, operation) => {
    if (state.running > 0) state.overlapped = true;
    state.running++;
    const entry = { kind, name: path.basename(filePath), at: clock.now() - started, currentAtStart: operation.current() };
    scans.push(entry);
    try {
      const gate = gates.shift();
      if (gate) await gate.promise;
      entry.currentAtEnd = operation.current();
      return result(filePath);
    } finally { state.running--; }
  };
  const noop = () => {};
  const context = vm.createContext({
    path, Promise, Set, Map,
    Date: { now: clock.now },
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    console: { log: noop, warn: noop, error: (...args) => logs.push(args.join(' ')) },
    chokidar: { watch: () => ({ on: (event, handler) => { handlers[event] = handler; }, close: noop }) },
    accountSession: { generation: 1 }, acceptedSourceWatchSubscriptions: new Map(), watchers: new Map(),
    lastFileActivity: new Map(), inactivityNotified: new Set(), designAppRunningCache: new Map(),
    scannedDesignFiles: new Map(), designFilePids: new Map(), assetBaselineScans: new Map(),
    watchingActivationTokens: new Map(), figmaFirstImportIntents: new Map(),
    isAcceptedSourceWatchSubscriptionCurrent: () => state.active, isWithinDefaultWatchRoots: () => true,
    normalizeTrackedFilePath: value => (typeof value === 'string' ? value.trim().toLowerCase() : ''),
    captureWatchingScanEvent: () => { let open = true; return { current: () => open && state.active, close() { open = false; } }; },
    captureProjectOperation: () => {
      let open = true; const revision = state.scopeRevision;
      return { close() { open = false; }, current: () => open && state.active && state.scopeRevision === revision,
        currentIgnoringScope: () => open && state.active, adoptScope: () => open };
    },
    isBoundWatchingActivationCurrent: () => state.active,
    getProjects: () => [], getProjectByIdFast: () => ({}), getFreshActiveWatchingProject: () => (state.active ? {} : null),
    isAcceptedProjectFilePath: (_project, filePath) => state.accepted.has(filePath),
    isUnacceptedGenericChangeInCurrentWatchSession: async (_project, filePath, stats) => (
      state.accepted.has(filePath) || state.session(stats)),
    getBoundedChokidarAddStats: async () => ({}),
    mutateProject: (_projectId, mutate) => mutate({ files: [] }),
    stageLiveObservedFile: (_project, entry, options) => {
      if (state.accepted.has(entry.path) || !options.allowDirect) return { changed: false };
      state.accepted.add(entry.path);
      return { changed: true, decision: 'direct-add' };
    },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add' }, OBSERVER_KINDS: { CHOKIDAR: 'chokidar' },
    recordSessionObservedFile: noop, markCurrentSessionFilesystemEvidence: noop, sendProjectFileStateToRenderer: noop,
    clearCurrentSessionFilesystemEvidence: noop, waitForLsofIdle: async () => {},
    runScanOnOpen: scan('open', filePath => (scanOnOpen ? scanOnOpen(filePath) : { success: true })),
    runScanOnSave: scan('psd-save'), runScanOnSavePresentation: scan('embedded'),
    pollLastUsedForProject: () => { polls.push(clock.now() - started); },
    ...Object.fromEntries(['closeExistingAssetsNotifications', 'closeNeedsSaveNotifications', 'dropFigmaInitialSnapshotGate',
      'discardFigmaFirstImportRun', 'stopLsofPolling', 'stopFigmaPolling', 'stopPsPolling'].map(name => [name, noop])),
  });
  vm.runInContext(`${PRODUCTION}
    globalThis.api = { installWatcher, stopWatching, getWatcherCoordinator, activateWatcherCoordinator, cancelWatcherCoordinator,
      pauseWatcherCoordinatorForPackage, resumeWatcherCoordinatorAfterPackage, runBackgroundWatcherOperation,
      startLastUsedPolling, stopLastUsedPolling, cancelPendingSaveScans,
      sizes: () => [runningSaveScans.size, heldSaveEvents.size, watcherStartupTimers.size, lastUsedPollers.size] };`, context);
  const api = context.api;
  api.activateWatcherCoordinator(PROJECT);
  api.installWatcher(PROJECT, 1, ['/synthetic']);
  return {
    api, context, clock, state, scans, logs, polls, handlers,
    kinds: () => scans.map(entry => entry.kind),
    emit: (event, filePath, stats) => Promise.resolve(handlers[event](filePath, stats)),
    hold() { const gate = {}; gate.promise = new Promise(resolve => { gate.release = resolve; }); gates.push(gate); return gate; },
    async pause() {
      const result = { drained: null };
      result.done = api.pauseWatcherCoordinatorForPackage(PROJECT).then(value => { result.drained = value; });
      await settle();
      return result;
    },
  };
}

const AI = '/synthetic/Design.ai', PSD = '/synthetic/Design.psd', INDD = '/synthetic/Design.indd';

// --- 1. Atomic saves reported as 'add' ---

for (const ext of ['.pptx', '.key']) {
  for (const event of ['add', 'change']) {
    test(`${ext} ${event} finds linked then embedded assets, never both at once`, async () => {
      const deck = `/synthetic/Deck${ext}`, f = fixture({ accepted: [deck] });
      f.emit(event, deck);
      await f.clock.advance(1000);
      f.emit(event, deck);
      const linked = f.hold();
      await f.clock.advance(10000);
      assert.deepEqual(f.kinds(), ['open'], 'embedded discovery waits for the linked scan');
      linked.release();
      await f.clock.advance(0);
      assert.deepEqual(f.kinds(), ['open', 'embedded'], 'two saves end in one scan of each kind');
      assert.equal(f.state.overlapped, false);
      assert.ok(f.scans.every(entry => entry.currentAtStart));
    });
  }
}

test('a failed linked presentation scan does not cost the embedded media', async () => {
  const deck = '/synthetic/Deck.pptx';
  const f = fixture({ accepted: [deck], scanOnOpen: () => { throw new Error('synthetic parser failure'); } });
  f.emit('change', deck);
  await f.clock.advance(5000);
  assert.deepEqual(f.kinds(), ['open', 'embedded']);
});

test('an added PSD keeps scan-on-open, and a scan skipped as too recent is followed by a save scan', async () => {
  const normal = fixture({ accepted: [PSD] });
  normal.emit('add', PSD);
  await normal.clock.advance(10000);
  assert.deepEqual(normal.kinds(), ['open'], 'no second parse after a completed scan');

  const skipped = fixture({ accepted: [PSD], scanOnOpen: () => ({ success: true, skipped: 'ordinary-scan-debounced' }) });
  skipped.emit('add', PSD);
  await skipped.clock.advance(10000);
  assert.deepEqual(skipped.scans.map(entry => [entry.kind, entry.at]), [['open', 500], ['psd-save', 2500]]);
});

test('other added formats keep one immediate scan-on-open, and images are never captured', async () => {
  const f = fixture({ accepted: [AI, INDD] });
  f.emit('add', AI);
  f.emit('add', INDD);
  await f.clock.advance(10000);
  assert.deepEqual(f.scans.map(entry => [entry.kind, entry.name]), [['open', 'Design.ai'], ['open', 'Design.indd']]);

  const images = fixture();
  for (const name of ['a.png', 'a.jpg', 'a.tiff', 'a.gif', 'a.webp', 'a.svg']) {
    images.emit('add', `/synthetic/${name}`);
    images.emit('change', `/synthetic/${name}`);
  }
  await images.clock.advance(10000);
  assert.deepEqual(images.scans, []);
  assert.equal(images.state.accepted.size, 0);
});

// --- 2. Illustrator bursts ---

test('a burst of Illustrator changes ends in one scan 1500 ms after the last admission', async () => {
  const f = fixture({ accepted: [AI] });
  // Events at 0, 300, ... 1500 ms. The last one joins the admission that ends at 1700 ms.
  for (let i = 0; i < 6; i++) { f.emit('change', AI); await f.clock.advance(300); }
  await f.clock.advance(10000);
  assert.deepEqual(f.scans.map(entry => [entry.kind, entry.at]), [['open', 3200]]);
  assert.equal(f.clock.size(), 0);
});

test('a save during a running Illustrator scan gets its own scan', async () => {
  const f = fixture({ accepted: [AI] }), first = f.hold();
  f.emit('change', AI);
  await f.clock.advance(2000);
  assert.equal(f.scans.length, 1);
  f.emit('change', AI);
  await f.clock.advance(600);
  first.release();
  await f.clock.advance(5000);
  assert.equal(f.scans.length, 2);
});

test('different Illustrator files do not cancel each other', async () => {
  const other = '/synthetic/Other.ai', f = fixture({ accepted: [AI, other] });
  f.emit('change', AI);
  f.emit('change', other);
  await f.clock.advance(10000);
  assert.deepEqual(f.scans.map(entry => entry.name).sort(), ['Design.ai', 'Other.ai']);
});

for (const [name, stop] of [
  ['stopWatching', f => f.api.stopWatching(PROJECT)],
  ['a retired activation', f => { f.state.active = false; }],
  ['cancelling every project', f => f.api.cancelPendingSaveScans()],
]) {
  test(`${name} cancels pending save scans and settles the Illustrator callback`, async () => {
    const deck = '/synthetic/Deck.pptx', f = fixture({ accepted: [AI, PSD, deck] });
    let settled = false;
    f.emit('change', AI).then(() => { settled = true; });
    f.emit('change', PSD);
    f.emit('change', deck);
    await f.clock.advance(1600);
    assert.equal(settled, false);
    stop(f);
    await settle();
    if (name !== 'a retired activation') {
      assert.equal(settled, true, 'settled without waiting for the debounce');
      assert.equal(f.clock.size(), 0, 'the timers are cleared at once');
    }
    await f.clock.advance(10000);
    assert.equal(settled, true);
    assert.deepEqual(f.scans, []);
    assert.equal(f.clock.size(), 0, 'no timer is left');
  });
}

test('a scope revision during the debounce does not discard the save, and one during the scan still retires it', async () => {
  const f = fixture({ accepted: [AI] });
  f.emit('change', AI);
  await f.clock.advance(1000);
  f.state.scopeRevision++;
  const gate = f.hold();
  await f.clock.advance(1000);
  assert.equal(f.scans[0]?.currentAtStart, true);
  f.state.scopeRevision++;
  gate.release();
  await settle();
  assert.equal(f.scans[0].currentAtEnd, false);
});

// --- 3. Change admission on the coordinator ---

test('change admission holds the coordinator, its scan does not', async () => {
  const f = fixture({ accepted: [INDD] }), gate = f.hold();
  const running = () => f.api.getWatcherCoordinator(PROJECT).snapshot(PROJECT).runningKind;
  f.emit('change', INDD);
  await f.clock.advance(400);
  assert.equal(running(), 'chokidar-change');
  await f.clock.advance(200);
  assert.equal(f.scans.length, 1);
  assert.equal(running(), null);
  gate.release();
  await settle();
  assert.deepEqual([...f.api.sizes()], [0, 0, 0, 0]);
});

test('a change that waits behind another observer is still scanned', async () => {
  const f = fixture({ accepted: [INDD] });
  let release;
  f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => new Promise(resolve => { release = resolve; }));
  f.emit('change', INDD);
  f.emit('change', INDD);
  await f.clock.advance(1000);
  assert.deepEqual(f.scans, []);
  release();
  await f.clock.advance(5000);
  assert.equal(f.scans.length, 1);
});

test('a fresh save is not lost behind a stale event for the same new file', async () => {
  const f = fixture();
  f.state.session = stats => stats.fresh;
  f.emit('change', INDD, { fresh: false });
  await f.clock.advance(100);
  f.emit('change', INDD, { fresh: true });
  await f.clock.advance(5000);
  assert.equal(f.state.accepted.has(INDD), true);
  assert.equal(f.scans.length, 1);
});

test('more simultaneous changes than the deferred queue holds are all scanned', async () => {
  const files = Array.from({ length: 70 }, (_, index) => `/synthetic/File_${index}.indd`);
  const f = fixture({ accepted: files });
  for (const file of files) f.emit('change', file);
  await f.clock.advance(120000);
  assert.equal(new Set(f.scans.map(entry => entry.name)).size, 70);
  assert.equal(f.clock.size(), 0);
});

// --- 4. Package drain ---

test('a package drain starts pending save scans at once and waits for them', async () => {
  const deck = '/synthetic/Deck.pptx', f = fixture({ accepted: [AI, PSD, deck] });
  f.emit('change', AI); f.emit('change', PSD); f.emit('change', deck);
  await f.clock.advance(1550);
  assert.deepEqual(f.scans, []);
  const gates = [f.hold(), f.hold(), f.hold()], before = f.clock.now();
  const pause = await f.pause();
  assert.deepEqual(f.kinds().sort(), ['open', 'open', 'psd-save']);
  assert.equal(pause.drained, null);
  for (const gate of gates) gate.release();
  await pause.done;
  assert.equal(pause.drained, true);
  assert.equal(f.clock.now(), before, 'the drain does not wait out a debounce');
  assert.equal(f.kinds().includes('embedded'), true);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(10000);
  assert.equal(f.scans.length, 4, 'a flushed scan does not run again');
});

test('a drain waits for a running immediate scan and gives up at its existing limit', async () => {
  const f = fixture({ accepted: [INDD] }), gate = f.hold();
  f.emit('change', INDD);
  await f.clock.advance(600);
  const pause = await f.pause();
  await f.clock.advance(14000);
  assert.equal(pause.drained, null);
  await f.clock.advance(2000);
  assert.equal(pause.drained, false);
  gate.release();
});

test('saves interrupted by or reported during a package scan run once after it', async () => {
  const f = fixture({ accepted: [AI, INDD, PSD] });
  f.emit('change', INDD);
  f.emit('change', PSD);
  await f.clock.advance(100);
  const pause = await f.pause();
  await f.clock.advance(1000);
  assert.equal(pause.drained, true, 'the drain waited for the admission in progress');
  f.emit('change', AI); f.emit('change', AI);
  await f.clock.advance(10000);
  assert.deepEqual(f.scans, [], 'nothing scans while the package scan owns the project');
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(10000);
  assert.deepEqual(f.scans.map(entry => entry.name).sort(), ['Design.ai', 'Design.indd', 'Design.psd']);
});

test('saves held for a package scan are dropped when watching stops', async () => {
  const f = fixture({ accepted: [AI] });
  await f.pause();
  f.emit('change', AI);
  await settle();
  assert.equal(f.api.sizes()[1], 1);
  f.api.stopWatching(PROJECT);
  assert.equal(f.api.sizes()[1], 0);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(10000);
  assert.deepEqual(f.scans, []);
});

test('a watcher error is logged once per code without its message or path', () => {
  const f = fixture();
  const error = Object.assign(new Error('EMFILE: too many open files, watch /synthetic/private'), { code: 'EMFILE', path: '/synthetic/private' });
  f.handlers.error(error);
  f.handlers.error(error);
  f.handlers.error(Object.assign(new Error('x'), { code: '/synthetic/private' }));
  f.handlers.error(undefined);
  assert.deepEqual(f.logs, ['[crate][watcher] chokidar error: EMFILE', '[crate][watcher] chokidar error: unknown']);
});

// --- 5. Last-used polling ---

test('last-used polling fires once at 10 s and then once per interval', async () => {
  const f = fixture();
  f.api.startLastUsedPolling(PROJECT, 1);
  f.api.startLastUsedPolling(PROJECT, 1);
  await f.clock.advance(9999);
  assert.deepEqual(f.polls, []);
  await f.clock.advance(1);
  assert.deepEqual(f.polls, [10000]);
  await f.clock.advance(20000);
  assert.deepEqual(f.polls, [10000, 20000, 30000]);
  f.api.stopLastUsedPolling(PROJECT);
  await f.clock.advance(30000);
  assert.equal(f.polls.length, 3);
  assert.equal(f.clock.size(), 0);
});

test('stopping last-used polling before the first poll leaves no timer, and a restart waits its own 10 s', async () => {
  const f = fixture();
  f.api.startLastUsedPolling(PROJECT, 1);
  await f.clock.advance(5000);
  f.api.stopLastUsedPolling(PROJECT);
  assert.equal(f.clock.size(), 0);
  assert.deepEqual([...f.api.sizes()], [0, 0, 0, 0]);
  f.api.startLastUsedPolling(PROJECT, 2);
  await f.clock.advance(9999);
  assert.deepEqual(f.polls, []);
  await f.clock.advance(1);
  assert.deepEqual(f.polls, [15000]);
});

test('last-used polling drops earlier path resolutions before awaiting a locator refresh', async () => {
  const alias = '/synthetic/Desktop/alias.png', candidate = '/synthetic/Desktop/new.png';
  const project = { watchStartedAt: 1000, files: [{ path: alias }], pendingFiles: [], workingSourceLocators: {} };
  const lookups = [], staged = [];
  let target = '/synthetic/Desktop/old.png';
  const context = vm.createContext({
    path, Date, console: { error: message => assert.fail(message) }, captureAccountCurrent: () => () => true,
    os: { homedir: () => '/synthetic' }, fs: { existsSync: () => true, realpathSync: { native(file) {
      if (file !== alias) return file;
      lookups.push(target);
      return target;
    } } },
    designAppRunningCache: new Map([[PROJECT, true]]), isActiveWatchingProject: () => true,
    getProjectByIdFast: () => project, appendICloudWorkspaceScanDirs: dirs => dirs,
    getKnownPackageOutputPaths: () => [], isAutoCaptureExcludedPath: () => false,
    execFileAsync: async () => ({ stdout: Buffer.from(candidate + '\0') }),
    refreshWorkingSourceLocators: async () => { await settle(); target = candidate; },
    mutateProject: (_id, mutate) => mutate(project),
    getTrackedFileDedupKey: (file, resolve) => resolve(file.path),
    stageLiveObservedFile: (_project, file, _options, getIndex) => {
      staged.push(getIndex().acceptedKeys.has(context.normalizeTrackedFilePath(file.path)));
      return { changed: false };
    },
  });
  vm.runInContext([constant('PRIMARY_DESIGN_EXTENSIONS'), constant('LSOF_IMAGE_EXTENSIONS'),
    ...['normalizeTrackedFilePath', 'getNormalizedPathSet', 'createLiveObservedFileStageContext',
      'createLiveObservedFileStageIndex', 'updateLiveObservedFileStageIndex', 'pollLastUsedForProjectCore'].map(fn),
  ].join('\n'), context);
  await context.pollLastUsedForProjectCore(PROJECT);
  assert.deepEqual(lookups, ['/synthetic/Desktop/old.png', candidate]);
  assert.deepEqual(staged, [true]);
});

test('last-used polling reads NUL-delimited Spotlight output and keeps every path exact', async () => {
  const expected = ['/synthetic/Desktop/two  spaces .d/ logo.png', '/synthetic/Desktop/line\nbreak.png',
    '/synthetic/Desktop/ leading/\n/caf\u00e9.psd'];
  const records = [...expected, '', '/synthetic/Desktop/notes.txt', '/synthetic/Desktop/deck.key', '/synthetic/Desktop/trailing.png '];
  const calls = [], staged = [];
  const context = vm.createContext({
    path, Date, Set, console: { error: message => assert.fail(message) }, captureAccountCurrent: () => () => true,
    os: { homedir: () => '/synthetic' }, fs: { existsSync: directory => !directory.endsWith('Downloads') },
    designAppRunningCache: new Map([[PROJECT, true]]), isActiveWatchingProject: () => true,
    getProjectByIdFast: () => ({ watchStartedAt: 1000, files: [], pendingFiles: [] }),
    appendICloudWorkspaceScanDirs: directories => directories, getKnownPackageOutputPaths: () => [],
    isAutoCaptureExcludedPath: () => false, getNormalizedPathSet: () => new Set(), normalizeTrackedFilePath: value => value,
    execFileAsync: async (...args) => {
      calls.push(JSON.parse(JSON.stringify(args)));
      return { stdout: Buffer.from(`${records.join('\0')}\0`, 'utf8'), stderr: Buffer.alloc(0) };
    },
    mutateProject: (_projectId, mutate) => mutate({ files: [], pendingFiles: [] }),
    stageLiveObservedFile: (_project, file, options) => { staged.push([file.path, file.source, options.forcePending]); return { changed: false }; },
  });
  await vm.runInContext(`${constant('PRIMARY_DESIGN_EXTENSIONS')}${constant('LSOF_IMAGE_EXTENSIONS')}${fn('pollLastUsedForProjectCore')}
    pollLastUsedForProjectCore(${JSON.stringify(PROJECT)});`, context);
  assert.deepEqual(calls, [['/usr/bin/mdfind',
    ['-0', '-onlyin', '/synthetic/Desktop', '-onlyin', '/synthetic/Documents', 'kMDItemLastUsedDate >= $time.iso(1970-01-01T00:00:01.000Z)'],
    { timeout: 15000, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }]]);
  assert.deepEqual(staged, expected.map(filePath => [filePath, 'lastused-poll', true]));
});

// CI regression (provenance-dual-write 'chokidar deferred stat'): a change
// admission held on a deferred stat makes the 500 ms live-app poll wait, so the
// poll starts only after the account was retired.
for (const mode of ['clock', 'generation', 'identity', 'valid']) {
  test(`observers queued behind a deferred change stat write nothing after account retirement: ${mode}`, async () => {
    const f = fixture(), account = { allowed: true, generation: 1, identity: { id: 'account-a' } };
    let releaseStat, statStarted = false;
    const writes = [];
    Object.assign(f.context, {
      accountSession: { canUseWorkspace: () => account.allowed, get generation() { return account.generation; },
        snapshot: () => ({ identity: account.identity }) },
      // Nothing stops watching here: access lapses before any account event arrives.
      captureWatchingScanEvent: () => {
        const assertCurrent = f.context.captureAccountAuthorization();
        return { close() {}, current: () => { try { assertCurrent(); return true; } catch (_) { return false; } } };
      },
      isUnacceptedGenericChangeInCurrentWatchSession: () => new Promise(resolve => { releaseStat = () => resolve(true); statStarted = true; }),
      mutateProject: (_projectId, mutate) => { const result = mutate({ files: [] }); if (result) writes.push('change'); return result; },
      psInProgressEntries: new Map(), clearIllustratorContinuationSnapshot() {},
      pollPsForProjectCore: async () => { writes.push('live-app'); },
      pollLastUsedForProjectCore: async () => { writes.push('last-used'); },
    });
    vm.runInContext(['captureAccountAuthorization', 'captureAccountCurrent', 'pollPsForProject', 'pollLastUsedForProject'].map(fn).join(''), f.context);
    f.clock.setTimeout(() => f.context.pollPsForProject(PROJECT, 1), 500);
    f.clock.setTimeout(() => f.context.pollLastUsedForProject(PROJECT, 1), 500);
    await f.clock.advance(10);
    const changing = f.emit('change', AI);
    await f.clock.advance(600);
    assert.equal(statStarted, true);
    const coordinator = f.api.getWatcherCoordinator(PROJECT);
    assert.deepEqual([...coordinator.snapshot(PROJECT).pendingKinds], ['live-app', 'last-used']);
    if (mode === 'clock') account.allowed = false;
    if (mode === 'generation') account.generation++;
    if (mode === 'identity') account.identity = { id: 'account-b' };
    releaseStat();
    await f.clock.advance(10000);
    await changing;
    assert.deepEqual(writes, mode === 'valid' ? ['change', 'live-app', 'last-used'] : []);
    assert.deepEqual(f.kinds(), mode === 'valid' ? ['open'] : []);
    assert.equal(coordinator.snapshot(PROJECT).running, false);
    assert.deepEqual([...coordinator.snapshot(PROJECT).pendingKinds], []);
  });
}

// --- 6. Review round 1: saves reported only as 'add' (B1) ---

const decks = ['/synthetic/Deck.pptx', '/synthetic/Deck.key'];
for (const file of [PSD, ...decks]) {
  const expected = file === PSD ? ['open'] : ['open', 'embedded'];
  for (const when of ['reported during', 'interrupted by']) {
    test(`an accepted ${path.extname(file)} save seen only as 'add' and ${when} a package scan runs once after it`, async () => {
      const f = fixture({ accepted: [file] });
      if (when === 'interrupted by') { f.emit('add', file); await f.clock.advance(100); }
      const pause = await f.pause();
      if (when === 'reported during') { f.emit('add', file); f.emit('add', file); }
      await f.clock.advance(20000);
      assert.equal(pause.drained, true);
      assert.deepEqual(f.scans, [], 'nothing scans while the package scan owns the project');
      f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
      await f.clock.advance(20000);
      assert.deepEqual(f.kinds(), expected);
      assert.ok(f.scans.every(entry => entry.currentAtStart));
      assert.equal(f.clock.size(), 0);
    });
  }
}

test("an 'add' parse cut short by a package scan runs again after it, with the PSD follow-up intact", async () => {
  const f = fixture({ accepted: [PSD], scanOnOpen: () => ({ success: true, skipped: 'ordinary-scan-debounced' }) }), first = f.hold();
  f.emit('add', PSD);
  await f.clock.advance(600);
  const pause = await f.pause();
  first.release();
  await pause.done;
  assert.deepEqual(f.scans.map(entry => [entry.kind, entry.currentAtEnd]), [['open', false]]);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(20000);
  assert.deepEqual(f.kinds(), ['open', 'open', 'psd-save']);
});

test("a same-file 'add' during the parse of an earlier one is parsed too, and one before it is not parsed twice", async () => {
  const f = fixture({ accepted: [PSD] }), first = f.hold();
  f.emit('add', PSD);
  await f.clock.advance(600);
  assert.deepEqual(f.kinds(), ['open']);
  f.emit('add', PSD); f.emit('add', PSD);
  await f.clock.advance(1500);
  assert.equal(f.scans.length, 1, 'no overlap with the running parse');
  first.release();
  await f.clock.advance(20000);
  assert.deepEqual(f.kinds(), ['open', 'open']);
  assert.equal(f.state.overlapped, false);

  const early = fixture({ accepted: [PSD] });
  early.emit('add', PSD);
  await early.clock.advance(100);
  early.emit('add', PSD);
  await early.clock.advance(20000);
  assert.deepEqual(early.kinds(), ['open'], 'the parse that had not started reads both saves');
});

test("more accepted 'add' saves than the deferred queue holds are all scanned", async () => {
  const files = Array.from({ length: 70 }, (_, index) => `/synthetic/File_${index}.psd`), f = fixture({ accepted: files });
  for (const file of files) f.emit('add', file);
  await f.clock.advance(120000);
  assert.deepEqual(f.scans.map(entry => entry.name).sort(), files.map(file => path.basename(file)).sort());
  assert.equal(f.clock.size(), 0);
});

test("a new file's 'add' stays fail closed, and a file removed during the package scan is not admitted again", async () => {
  const f = fixture();
  f.emit('add', PSD);
  await f.clock.advance(100);
  await f.pause();
  f.emit('add', decks[0]);
  await f.clock.advance(5000);
  assert.equal(f.api.sizes()[1], 0, 'nothing is held');
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(20000);
  assert.equal(f.state.accepted.size, 0);
  assert.deepEqual(f.scans, []);

  const removed = fixture({ accepted: [PSD] });
  await removed.pause();
  removed.emit('add', PSD);
  await settle();
  removed.state.accepted.delete(PSD);
  removed.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await removed.clock.advance(20000);
  assert.equal(removed.state.accepted.size, 0);
  assert.deepEqual(removed.scans, []);
});

// --- 7. Review round 1: one presentation scan per file at a time (B2) ---

// Leaves save A's embedded extraction open, with a later save already past its debounce.
async function overlappingPresentationSaves(deck, accepted = [deck]) {
  const f = fixture({ accepted });
  const linked = f.hold(), embedded = f.hold();
  f.emit('change', deck);
  await f.clock.advance(2500);
  linked.release();
  await settle();
  assert.deepEqual(f.kinds(), ['open', 'embedded']);
  for (let save = 0; save < 2; save++) { f.emit('change', deck); await f.clock.advance(3000); }
  return { f, embedded };
}

for (const deck of decks) {
  test(`saves during a running ${path.extname(deck)} extraction end in one later scan and never overlap it`, async () => {
    const { f, embedded } = await overlappingPresentationSaves(deck);
    assert.deepEqual(f.kinds(), ['open', 'embedded'], 'the next save waits for the running extraction');
    assert.equal(f.clock.size(), 0, 'it waits without a timer');
    f.state.scopeRevision++;
    embedded.release();
    await f.clock.advance(10000);
    assert.deepEqual(f.kinds(), ['open', 'embedded', 'open', 'embedded']);
    assert.equal(f.state.overlapped, false);
    assert.equal(f.scans[2].currentAtStart, true, 'the later scan binds the scope it starts under');
    assert.deepEqual([...f.api.sizes()], [0, 0, 0, 0]);
  });
}

test('a different presentation does not wait for the running one', async () => {
  const { f, embedded } = await overlappingPresentationSaves(decks[0], decks);
  f.emit('change', decks[1]);
  await f.clock.advance(3000);
  assert.deepEqual(f.scans.slice(2).map(entry => entry.name), ['Deck.key', 'Deck.key']);
  embedded.release();
  await settle();
});

test('a package drain covers the running presentation scan and the save waiting behind it', async () => {
  const { f, embedded } = await overlappingPresentationSaves(decks[0]);
  const later = f.hold(), pause = await f.pause();
  embedded.release();
  await settle();
  assert.deepEqual(f.kinds(), ['open', 'embedded', 'open']);
  assert.equal(pause.drained, null, 'the waiting save is part of the drain');
  later.release();
  await pause.done;
  assert.equal(pause.drained, true);
  assert.deepEqual(f.kinds(), ['open', 'embedded', 'open', 'embedded']);
  assert.equal(f.state.overlapped, false);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(20000);
  assert.equal(f.scans.length, 4);
});

for (const [name, stop] of [
  ['stopWatching', f => f.api.stopWatching(PROJECT)],
  ['cancelling every project', f => f.api.cancelPendingSaveScans()],
  ['a retired activation', f => { f.state.active = false; }],
]) {
  test(`${name} drops the presentation save waiting behind a running scan`, async () => {
    const { f, embedded } = await overlappingPresentationSaves(decks[0]);
    stop(f);
    embedded.release();
    await f.clock.advance(20000);
    assert.deepEqual(f.kinds(), ['open', 'embedded']);
    assert.equal(f.state.overlapped, false);
    assert.equal(f.clock.size(), 0);
    assert.equal(f.api.sizes()[0], 0);
  });
}

// --- 8. Review round 1: work belongs to the account that requested it (B3) ---
// Only the permission predicate is simulated; no account, sign-in or network is used.

const ACCOUNT_STATES = ['clock', 'generation', 'identity', 'notified', 'valid'];
function syntheticAccount() {
  const account = { expired: false, status: 'signed_in', generation: 1, id: 'account-a' };
  return {
    session: { canUseWorkspace: () => !account.expired && account.status === 'signed_in',
      get generation() { return account.generation; }, snapshot: () => ({ identity: { id: account.id } }) },
    change(mode) {
      if (mode === 'clock') account.expired = true;
      if (mode === 'generation') account.generation++;
      if (mode === 'identity') account.id = 'account-b';
      if (mode === 'notified') account.status = 'offline';
    },
  };
}
const deferred = () => { const gate = {}; gate.promise = new Promise(resolve => { gate.release = resolve; }); return gate; };
const LAST_USED = ['captureAccountAuthorization', 'captureAccountCurrent', 'pollLastUsedForProjectCore', 'pollLastUsedForProject'];
const LIVE_APP = ['captureAccountAuthorization', 'captureAccountCurrent', 'clearIllustratorContinuationSnapshot', 'pollPsForProjectCore', 'pollPsForProject'];

for (const mode of ACCOUNT_STATES) {
  for (const wait of ['Spotlight query', 'locator refresh']) {
    test(`last-used polling records nothing once access changes during its ${wait}: ${mode}`, async () => {
      const f = fixture(), account = syntheticAccount(), gate = deferred(), writes = [], events = [];
      let reached = false, refreshCurrent = null;
      const pauseAt = async name => { if (name === wait) { reached = true; await gate.promise; } };
      Object.assign(f.context, {
        accountSession: account.session, designAppRunningCache: new Map([[PROJECT, true]]), isActiveWatchingProject: () => true,
        Date, os: { homedir: () => '/synthetic' }, fs: { existsSync: () => true },
        getProjectByIdFast: () => ({ watchStartedAt: 1000, files: [], pendingFiles: [], workingSourceLocators: {} }),
        appendICloudWorkspaceScanDirs: directories => directories, getKnownPackageOutputPaths: () => [],
        isAutoCaptureExcludedPath: () => false, getNormalizedPathSet: () => new Set(), deduplicateFiles: files => files,
        execFileAsync: async () => { await pauseAt('Spotlight query'); return { stdout: Buffer.from('/synthetic/Desktop/logo.png\0') }; },
        refreshWorkingSourceLocators: async (_projectId, _paths, current) => { await pauseAt('locator refresh'); refreshCurrent = current(); },
        stageLiveObservedFile: () => ({ changed: true }),
        mutateProject: (_projectId, mutate) => { const result = mutate({ files: [] }); if (result) writes.push('project'); return result; },
        sendProjectFileStateToRenderer: () => events.push('files'),
      });
      vm.runInContext(`${constant('LSOF_IMAGE_EXTENSIONS')}${LAST_USED.map(fn).join('')}`, f.context);
      const polling = f.context.pollLastUsedForProject(PROJECT, 1);
      await settle();
      assert.equal(reached, true);
      account.change(mode);
      gate.release();
      await polling;
      assert.deepEqual([writes, events], mode === 'valid' ? [['project'], ['files']] : [[], []]);
      assert.equal(refreshCurrent, mode === 'valid' ? true : wait === 'locator refresh' ? false : null);
      assert.deepEqual(f.logs, []);
    });
  }

  for (const wait of ['app query', 'locator refresh', 'Photoshop check', 'Photoshop script', 'InDesign check', 'evidence refresh']) {
    test(`live-app polling records nothing once access changes during its ${wait}: ${mode}`, async () => {
      const f = fixture(), account = syntheticAccount(), gate = deferred(), records = [];
      let reached = false, checks = 0;
      const pauseAt = async name => { if (name === wait) { reached = true; await gate.promise; } };
      const record = name => (...args) => { records.push(name); return args; };
      const snapshots = new Map([[PROJECT, { activationToken: 1, current: 'a' }]]);
      const noop = () => {};
      Object.assign(f.context, {
        accountSession: account.session, isActiveWatchingProject: () => true, getFreshActiveWatchingProject: () => ({}),
        watchingActivationTokens: new Map([[PROJECT, 1]]),
        psInProgress: new Set(), psInProgressEntries: new Map(), illustratorContinuationSnapshots: snapshots,
        createPsInProgressEntry: () => ({ settle: noop, wait: async () => {} }), clearPsInProgressEntry: noop,
        logLiveAppDiagnostic: noop, logLiveAppEvidenceUnavailable: noop, redactFigmaLogText: value => value,
        getIllustratorSnapshotFailureReason: () => null, getSafeLiveAppUnavailableReason: () => 'synthetic',
        queryIllustratorActiveState: async () => { await pauseAt('app query'); return { running: false, activeState: { documents: [] } }; },
        refreshWorkingSourceLocators: async (_projectId, _paths, current) => {
          await pauseAt('locator refresh');
          if (current()) records.push('locators');
        },
        getNativeProcessCommands: async () => {
          const photoshop = checks++ === 0;
          await pauseAt(photoshop ? 'Photoshop check' : 'InDesign check');
          return photoshop ? ['Adobe Photoshop'] : [];
        },
        PS_DOJAVASCRIPT: '', psDoJavascriptAS: () => '', LIVE_APP_OBSERVER_METHODS: {},
        runOsascriptInPrivateTemp: async () => { await pauseAt('Photoshop script'); return { stdout: '/synthetic/logo.png\n' }; },
        createLinkedAssetLiveEvidenceRecord: evidence => evidence,
        // Captured late, so on its own it would accept whoever is signed in by then.
        captureProjectOperation: () => ({ current: () => true, currentIgnoringScope: () => true, adoptScope: () => true, close: noop }),
        applyLiveAppEvidenceRefresh: async (_projectId, _records, _token, operation) => {
          await pauseAt('evidence refresh');
          if (!operation.current()) return { cancelled: true };
          records.push('evidence');
          return { stagedByApp: [['photoshop', 1]], stagedCount: 1, stagedStates: [] };
        },
        observeIllustratorWorkingSourceContinuation: record('continuation'),
        recordLiveAppStatusBreadcrumb: record('breadcrumb'),
      });
      vm.runInContext(LIVE_APP.map(fn).join(''), f.context);
      const polling = f.context.pollPsForProject(PROJECT, 1);
      await settle();
      assert.equal(reached, true);
      const before = records.length;
      account.change(mode);
      gate.release();
      await polling;
      if (mode === 'valid') {
        assert.ok(records.includes('evidence') && records.includes('continuation'));
        assert.equal(snapshots.size, 1);
      } else {
        assert.deepEqual(records.slice(before), [], 'nothing is recorded after access changed');
        assert.equal(snapshots.size, 0, "this activation's continuation snapshot is retired");
      }
      assert.deepEqual(f.logs, []);
      assert.equal(f.context.psInProgress.size, 0);
    });
  }

  for (const kind of ['queued add', 'package-held add', 'package-held change']) {
    test(`a ${kind} keeps the account it arrived under: ${mode}`, async () => {
      const f = fixture({ accepted: kind === 'queued add' ? [] : [PSD] }), account = syntheticAccount(), writes = [], events = [];
      vm.runInContext(['captureAccountAuthorization', 'captureWatchingScanEvent'].map(fn).join(''), f.context);
      Object.assign(f.context, {
        accountSession: account.session, watchingActivationSequence: 1, isActiveWatchingProject: () => true,
        captureProjectOperation: () => {
          const current = f.context.captureWatchingScanEvent(PROJECT, 1), revision = f.state.scopeRevision;
          return { close: current.close, current: () => current.current() && f.state.scopeRevision === revision,
            currentIgnoringScope: current.current, adoptScope: () => true };
        },
        mutateProject: (_projectId, mutate) => { const result = mutate({ files: [] }); if (result) writes.push('project'); return result; },
        sendProjectFileStateToRenderer: () => events.push('files'),
      });
      const blocker = deferred();
      if (kind === 'queued add') f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => blocker.promise);
      else await f.pause();
      f.emit(kind.endsWith('change') ? 'change' : 'add', PSD);
      await f.clock.advance(100);
      account.change(mode);
      f.state.scopeRevision++;
      if (kind === 'queued add') blocker.release(); else f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
      await f.clock.advance(20000);
      const valid = mode === 'valid', added = valid && kind === 'queued add';
      assert.deepEqual([writes, events], added ? [['project'], ['files']] : [[], []]);
      assert.deepEqual(f.kinds(), valid ? [kind.endsWith('change') ? 'psd-save' : 'open'] : []);
      assert.ok(f.scans.every(entry => entry.currentAtStart), 'a scan binds the Illustrator scope it starts under');
      assert.equal(f.api.sizes()[1], 0);
      assert.equal(f.clock.size(), 0);
    });
  }
}

test('without a valid session the observers do not start, and a lapsed authorization does not come back', async () => {
  const f = fixture(), started = [];
  Object.assign(f.context, { accountSession: null, psInProgressEntries: new Map(), clearIllustratorContinuationSnapshot() {},
    pollPsForProjectCore: async () => { started.push('live-app'); }, pollLastUsedForProjectCore: async () => { started.push('last-used'); } });
  vm.runInContext(['captureAccountAuthorization', 'captureAccountCurrent', 'pollPsForProject', 'pollLastUsedForProject'].map(fn).join(''), f.context);
  await f.context.pollPsForProject(PROJECT, 1);
  await f.context.pollLastUsedForProject(PROJECT, 1);
  assert.deepEqual(started, []);

  let allowed = true;
  f.context.accountSession = { generation: 1, canUseWorkspace: () => allowed, snapshot: () => ({}) };
  const current = f.context.captureAccountCurrent();
  assert.equal(current(), true);
  allowed = false;
  assert.equal(current(), false);
  allowed = true;
  assert.equal(current(), false);
});

// --- 9. Review round 1: bounded change admission and overflow retries (B4) ---

function withProductionStat(f, stat) {
  f.context.fs = { promises: { stat } };
  vm.runInContext(`${constant('CHOKIDAR_ADD_STAT_TIMEOUT_MS')}${['isUnacceptedGenericChangeInCurrentWatchSession',
    'getBoundedChokidarAddStats'].map(fn).join('')}`, f.context);
  f.context.getFreshActiveWatchingProject = () => (f.state.active ? { watchStartedAt: 1000 } : null);
}

test('a change whose file times never arrive gives the coordinator back, and a late answer changes nothing', async () => {
  const f = fixture(), gate = deferred(), ran = [];
  let stats = 0;
  withProductionStat(f, () => { stats++; return gate.promise; });
  f.emit('change', PSD);
  f.emit('change', INDD, { mtimeMs: 2000, birthtimeMs: 2000 });
  await f.clock.advance(600);
  f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => { ran.push('live-app'); });
  await f.clock.advance(800);
  assert.deepEqual(ran, [], 'the stat has not reached its limit');
  await f.clock.advance(10000);
  assert.deepEqual(ran, ['live-app']);
  assert.equal(f.api.getWatcherCoordinator(PROJECT).snapshot(PROJECT).running, false);
  gate.release({ mtimeMs: 2000, birthtimeMs: 2000 });
  await f.clock.advance(10000);
  assert.deepEqual([...f.state.accepted], [INDD], 'supplied times need no stat; missing ones fail closed');
  assert.equal(stats, 1);
  assert.equal(f.clock.size(), 0);

  const accepted = fixture({ accepted: [PSD] });
  withProductionStat(accepted, () => assert.fail('an accepted file needs no stat'));
  accepted.emit('change', PSD);
  await accepted.clock.advance(5000);
  assert.deepEqual(accepted.kinds(), ['psd-save']);
});

test('a package scan during a change stat holds the save instead of refusing it', async () => {
  const f = fixture(), gate = deferred();
  let stats = 0;
  withProductionStat(f, () => (++stats === 1 ? gate.promise : Promise.resolve({ mtimeMs: 2000, birthtimeMs: 2000 })));
  f.emit('change', PSD);
  await f.clock.advance(600);
  const pause = await f.pause();
  await f.clock.advance(2000);
  assert.equal(pause.drained, true, 'the drain is bounded by the stat limit');
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(10000);
  assert.deepEqual([...f.state.accepted], [PSD]);
  assert.deepEqual(f.kinds(), ['psd-save']);
});

test('overflow keeps the latest save of each file behind one timer, recovers and lets other observers run', async () => {
  const files = Array.from({ length: 200 }, (_, index) => `/synthetic/File_${index}.indd`);
  const f = fixture({ accepted: files }), ran = [];
  withProductionStat(f, () => new Promise(() => {}));
  f.emit('change', PSD); // unaccepted: its stat never answers
  for (const file of files) f.emit('change', file);
  for (const file of files.slice(100)) f.emit('change', file);
  await settle();
  assert.equal(f.clock.size(), 2, 'the running admission and one retry timer');
  assert.deepEqual(f.scans, []);
  let polledAt = null;
  const poll = async () => {
    const result = await f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => { polledAt ??= f.clock.now(); }, { awaitDeferred: true });
    ran.push(result?.reason);
  };
  await f.clock.advance(40000);
  const asked = f.clock.now();
  poll();
  await f.clock.advance(160000);
  assert.ok(polledAt !== null && polledAt - asked < 2000, 'another observer is not queued behind the backlog');
  assert.deepEqual(ran, [undefined]);
  assert.deepEqual(f.scans.map(entry => entry.name).sort(), files.map(file => path.basename(file)).sort(), 'each file once');
  assert.equal(f.state.accepted.has(PSD), false);
  assert.equal(f.clock.size(), 0);
  assert.equal(f.api.sizes()[1], 0);
});

test('held saves leave room in the queue for other observers while a parse is slow', async () => {
  const files = Array.from({ length: 150 }, (_, index) => `/synthetic/File_${index}.psd`), f = fixture({ accepted: files });
  for (const file of files) f.emit('add', file);
  await f.clock.advance(5000);
  const slow = f.hold();
  await f.clock.advance(3000);
  let polled = false;
  f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => { polled = true; });
  slow.release();
  await f.clock.advance(2000);
  assert.equal(polled, true);
  await f.clock.advance(300000);
  assert.equal(f.scans.length, 150);
  assert.equal(f.clock.size(), 0);
});

for (const [name, stop] of [
  ['stopWatching', f => f.api.stopWatching(PROJECT)],
  ['cancelling the coordinator', f => { f.api.cancelWatcherCoordinator(PROJECT); f.api.cancelPendingSaveScans(); }],
]) {
  test(`${name} drops overflow saves and their timer at once`, async () => {
    const files = Array.from({ length: 100 }, (_, index) => `/synthetic/File_${index}.indd`), f = fixture({ accepted: files });
    for (const file of files) f.emit('change', file);
    await settle();
    assert.equal(f.api.sizes()[1], 1);
    stop(f);
    await settle();
    assert.equal(f.api.sizes()[1], 0);
    assert.equal(f.clock.size(), 1, 'only the delay of the admission that was running');
    await f.clock.advance(60000);
    assert.deepEqual(f.scans, []);
    assert.equal(f.clock.size(), 0);
  });
}

// --- 10. A deferred live-app poll settles with its reading ---

// Leaves a restarted activation's first lsof queued, with the coordinator idle and
// the drain timer not yet fired, then asks for a live-app poll of a healthy reading.
async function deferredRecoveryPoll() {
  const f = fixture(), account = syntheticAccount(), old = deferred(), order = [];
  const state = { reading: 'failed', status: 'failed-closed', settled: false, outcome: null };
  const snapshots = new Map([[PROJECT, { activationToken: 2, current: 'a' }]]);
  Object.assign(f.context, {
    accountSession: account.session, isActiveWatchingProject: () => true,
    psInProgress: new Set(), psInProgressEntries: new Map(), illustratorContinuationSnapshots: snapshots,
    pollPsForProjectCore: async () => {
      order.push('live-app');
      state.status = state.reading === 'healthy' ? 'ready' : 'failed-closed';
    },
  });
  vm.runInContext(['captureAccountAuthorization', 'captureAccountCurrent', 'clearIllustratorContinuationSnapshot',
    'pollPsForProject'].map(fn).join(''), f.context);
  const coordinator = f.api.getWatcherCoordinator(PROJECT);

  const oldPoll = f.api.runBackgroundWatcherOperation(PROJECT, 'live-app', () => old.promise);
  f.api.cancelWatcherCoordinator(PROJECT);
  f.api.activateWatcherCoordinator(PROJECT);
  const initial = await f.api.runBackgroundWatcherOperation(PROJECT, 'lsof', () => { order.push('lsof'); });
  assert.equal(initial.reason, 'coordinator-deferred');
  const first = await f.context.pollPsForProject(PROJECT, 2);
  assert.equal(first.reason, 'coordinator-coalesced', 'a poll that joins the running one settles at once');
  old.release();
  await oldPoll;
  await coordinator.waitForIdle(PROJECT);

  state.reading = 'healthy';
  const recovery = f.context.pollPsForProject(PROJECT, 2).then(outcome => { state.settled = true; state.outcome = outcome; });
  await settle();
  const { running, pendingKinds } = coordinator.snapshot(PROJECT);
  assert.equal(running, false);
  assert.deepEqual([...pendingKinds], ['lsof', 'live-app']);
  assert.deepEqual(order, [], 'the healthy reading has not run');
  assert.equal(state.status, 'failed-closed');
  assert.equal(state.settled, false, 'the poll has not settled before its reading');
  return { f, account, coordinator, order, state, snapshots, recovery };
}

test('a recovery live-app poll waits for its deferred reading after reactivation', async () => {
  const { f, coordinator, order, state, recovery } = await deferredRecoveryPoll();
  await f.clock.advance(0);
  assert.equal(state.settled, true);
  await recovery;
  assert.deepEqual(order, ['lsof', 'live-app']);
  assert.equal(state.status, 'ready');
  assert.equal(coordinator.snapshot(PROJECT).running, false);
  assert.deepEqual([...coordinator.snapshot(PROJECT).pendingKinds], []);
  assert.equal(f.clock.size(), 0);
});

for (const [name, end] of [
  ['stopWatching', f => f.api.stopWatching(PROJECT)],
  ['another reactivation', f => f.api.activateWatcherCoordinator(PROJECT)],
  ['a package scan', f => f.pause()],
]) {
  test(`${name} settles a deferred live-app poll without its reading`, async () => {
    const { f, order, state } = await deferredRecoveryPoll();
    await end(f);
    await settle();
    assert.equal(state.settled, true);
    assert.equal(state.outcome.reason, 'coordinator-invalidated');
    await f.clock.advance(20000);
    assert.deepEqual(order, []);
    assert.equal(state.status, 'failed-closed');
    assert.equal(f.clock.size(), 0);
  });
}

for (const mode of ACCOUNT_STATES.filter(state => state !== 'valid')) {
  test(`a deferred live-app poll settles without a reading once access changes: ${mode}`, async () => {
    const { f, account, order, state, snapshots } = await deferredRecoveryPoll();
    account.change(mode);
    await f.clock.advance(0);
    assert.equal(state.settled, true);
    assert.deepEqual(order, ['lsof']);
    assert.equal(state.status, 'failed-closed');
    assert.equal(snapshots.size, 0, "this activation's continuation snapshot is retired");
    assert.equal(f.clock.size(), 0);
  });
}

// --- 11. Review round 2: a file removed during a retried 'add' stays removed (B1) ---

for (const file of [PSD, decks[0]]) for (const wait of ['file times', 'session check']) for (const removed of [true, false]) {
  test(`a retried ${path.extname(file)} 'add' ${removed ? 'does not re-admit a file removed' : 'still scans a file kept'} during its ${wait}`, async () => {
    const f = fixture({ accepted: [file] }), gate = deferred(), staged = [], events = [];
    let reached = false;
    const pauseAt = async name => { if (name === wait) { reached = true; await gate.promise; } };
    // As with the SQLite store, every read is a detached copy of the project.
    const copy = () => ({ files: [...f.state.accepted].map(filePath => ({ path: filePath })) });
    const has = (project, filePath) => project.files.some(row => row.path === filePath);
    Object.assign(f.context, {
      getFreshActiveWatchingProject: copy, getProjectByIdFast: copy, isAcceptedProjectFilePath: has,
      getBoundedChokidarAddStats: async () => { await pauseAt('file times'); return {}; },
      isUnacceptedGenericChangeInCurrentWatchSession: async () => { await pauseAt('session check'); return true; },
      mutateProject: (_projectId, mutate) => mutate(copy()),
      stageLiveObservedFile: (project, entry) => {
        if (has(project, entry.path)) return { changed: false };
        staged.push(entry.path);
        f.state.accepted.add(entry.path);
        return { changed: true, decision: 'direct-add' };
      },
      sendProjectFileStateToRenderer: () => events.push('files'),
    });
    await f.pause();
    f.emit('add', file);
    await settle();
    f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
    await f.clock.advance(500);
    assert.equal(reached, true);
    if (removed) f.state.accepted.delete(file);
    gate.release();
    await f.clock.advance(20000);
    assert.deepEqual([staged, events], [[], []], 'nothing is admitted or published');
    assert.equal(f.state.accepted.has(file), !removed);
    assert.deepEqual(f.kinds(), removed ? [] : file === PSD ? ['open'] : ['open', 'embedded']);
    assert.equal(f.api.sizes()[1], 0);
    assert.equal(f.clock.size(), 0);
  });
}

// --- 12. Review round 2: no further query once access lapses (B3) ---
// Every process list and script is a recorded stand-in; only the predicate changes.

function liveAppFixture(account, pauseAt, { native }) {
  const f = fixture(), queries = [], noop = () => {};
  let nativeChecks = 0;
  const command = async name => { queries.push(name); await pauseAt(name); return { stdout: '' }; };
  Object.assign(f.context, {
    accountSession: account.session, isActiveWatchingProject: () => true, getFreshActiveWatchingProject: () => ({}),
    watchingActivationTokens: new Map([[PROJECT, 1]]),
    psInProgress: new Set(), psInProgressEntries: new Map(), illustratorContinuationSnapshots: new Map(),
    createPsInProgressEntry: () => ({ settle: noop, wait: async () => {} }), clearPsInProgressEntry: noop,
    logLiveAppDiagnostic: noop, logLiveAppEvidenceUnavailable: noop, recordLiveAppStatusBreadcrumb: noop,
    redactFigmaLogText: value => value, getSafeLiveAppUnavailableReason: () => 'synthetic',
    getIllustratorSnapshotFailureReason: () => 'synthetic', formatLiveAppSkipCounts: () => '',
    parseIllustratorActiveSessionOutput: () => ({ documents: [], links: [] }), normalizeLiveAppStatusErrorCategory: () => null,
    mergeLiveAppStatusCounts: () => ({}), countLiveAppStatusReasons: () => ({}), updateIllustratorActivationScope: () => null,
    AI_ACTIVE_SESSION_APPLESCRIPT: '',
    getNativeProcessCommands: async () => {
      const app = ['Illustrator', 'Photoshop', 'InDesign'][nativeChecks++];
      await pauseAt(`${app} native check`);
      return native(app);
    },
    execFileAsync: async (file, args) => {
      await command(`${path.basename(file)} ${args.at(-1)}`);
      return { stdout: args.at(-1) === 'command=' ? 'Adobe Illustrator\n' : '' };
    },
    execAsync: text => command(/Adobe \w+/.exec(text)[0]),
    runOsascriptInPrivateTemp: (_build, name) => command(name),
  });
  vm.runInContext([...LIVE_APP, 'isIllustratorProcessCommand', 'isIllustratorRunningForLiveEvidence',
    'queryIllustratorActiveState'].map(fn).join(''), f.context);
  return { f, queries };
}

const AI_SCRIPT = 'crate-ai-active-session.applescript';
const FALLBACK_QUERIES = ['pgrep Adobe Illustrator', 'ps comm=', 'ps command=', AI_SCRIPT, 'Adobe Photoshop', 'Adobe InDesign'];
for (const mode of ACCOUNT_STATES) {
  for (const [wait, native, expected] of [
    ['Illustrator native check', app => (app === 'Illustrator' ? ['Adobe Illustrator'] : []), [AI_SCRIPT]],
    ...['Illustrator native check', 'pgrep Adobe Illustrator', 'ps comm=', 'ps command=', 'Photoshop native check',
      'InDesign native check'].map(name => [name, () => null, FALLBACK_QUERIES]),
  ]) {
    test(`live-app polling asks nothing further once access changes during its ${wait}${native('') ? '' : ' (no native list)'}: ${mode}`, async () => {
      const account = syntheticAccount(), gate = deferred();
      let reached = false;
      const { f, queries } = liveAppFixture(account, async name => { if (name === wait) { reached = true; await gate.promise; } }, { native });
      const polling = f.context.pollPsForProject(PROJECT, 1);
      await settle();
      assert.equal(reached, true);
      const before = [...queries];
      account.change(mode);
      gate.release();
      await polling;
      assert.deepEqual(queries, mode === 'valid' ? expected : before);
      assert.deepEqual(f.logs, []);
    });
  }

  test(`last-used polling reads no project or package paths once access changes during its Spotlight query: ${mode}`, async () => {
    const f = fixture(), account = syntheticAccount(), gate = deferred(), reads = [], published = [];
    Object.assign(f.context, {
      accountSession: account.session, designAppRunningCache: new Map([[PROJECT, true]]), isActiveWatchingProject: () => true,
      Date, os: { homedir: () => '/synthetic' }, fs: { existsSync: () => true },
      getProjectByIdFast: () => ({ watchStartedAt: 1000, files: [], pendingFiles: [] }),
      appendICloudWorkspaceScanDirs: directories => directories, deduplicateFiles: files => files,
      getKnownPackageOutputPaths: () => { reads.push('outputs'); return []; },
      getNormalizedPathSet: () => { reads.push('files'); return new Set(); }, isAutoCaptureExcludedPath: () => false,
      execFileAsync: async () => { await gate.promise; return { stdout: Buffer.from('/synthetic/Desktop/logo.png\0') }; },
      stageLiveObservedFile: () => { published.push('staged'); return { changed: true }; },
      sendProjectFileStateToRenderer: () => published.push('files'),
    });
    vm.runInContext(`${constant('LSOF_IMAGE_EXTENSIONS')}${LAST_USED.map(fn).join('')}`, f.context);
    const polling = f.context.pollLastUsedForProject(PROJECT, 1);
    await settle();
    account.change(mode);
    gate.release();
    await polling;
    const valid = mode === 'valid';
    assert.deepEqual(reads, valid ? ['outputs', 'files', 'files'] : []);
    assert.deepEqual(published, valid ? ['staged', 'files'] : []);
    assert.deepEqual(f.logs, []);
  });
}

test('an Illustrator query without an account predicate behaves as before, and with a lapsed one is stale', async () => {
  const { f, queries } = liveAppFixture(syntheticAccount(), async () => {}, { native: () => ['Adobe Illustrator'] });
  const direct = await f.context.queryIllustratorActiveState(PROJECT, 1);
  assert.equal(direct.stale, undefined);
  assert.equal(direct.running, true);
  assert.deepEqual(queries, [AI_SCRIPT]);
  const lapsed = await f.context.queryIllustratorActiveState(PROJECT, 1, () => false);
  assert.deepEqual(Object.entries(lapsed), [['stale', true]]);
  assert.deepEqual(queries, [AI_SCRIPT]);
});

// --- 13. Review round 3: no script starts once access lapses while its file is written (B3) ---

// The production script runner over a recorded file system and launcher.
function withProductionScriptRunner(f, writeFile) {
  const calls = [];
  Object.assign(f.context, {
    os: { tmpdir: () => '/synthetic' }, TEMP_SCRIPT_DIR_PREFIX: 'test-', TEMP_SCRIPT_DIR_MODE: 0o700, TEMP_SCRIPT_FILE_MODE: 0o600,
    fs: { mkdtempSync: () => '/synthetic/private', chmodSync() {}, promises: {
      writeFile: async file => { calls.push(`write ${path.basename(file)}`); await writeFile(); },
      rm: async directory => { calls.push(`remove ${directory}`); },
    } },
    execFileAsync: async (file, args, options) => {
      calls.push(`${file} ${path.basename(args.at(-1))} ${Object.keys(options)}`);
      return { stdout: '' };
    },
  });
  vm.runInContext(['safeTempScriptName', 'runOsascriptInPrivateTemp'].map(fn).join(''), f.context);
  return calls;
}

for (const [app, script] of [['Illustrator', AI_SCRIPT], ['Photoshop', 'crate-ps-poll.applescript'], ['InDesign', 'crate-indd-poll.applescript']]) {
  test(`${app} polling starts no script once access changes while the script file is written`, async () => {
    for (const mode of ACCOUNT_STATES) {
      const account = syntheticAccount(), gate = deferred(), records = [];
      const { f } = liveAppFixture(account, async () => {}, { native: name => (name === app ? [`Adobe ${app}`] : []) });
      const calls = withProductionScriptRunner(f, () => gate.promise);
      Object.assign(f.context, {
        PS_DOJAVASCRIPT: '', psDoJavascriptAS: () => '', INDD_APPLESCRIPT: '', beginInDesignObservation: () => 1,
        parseInDesignActiveSessionOutput: () => ({ documents: [], links: [] }), parseDependableInDesignBaselineSnapshot() {},
        createInDesignLiveEvidenceRecords: () => [],
        recordLiveAppStatusBreadcrumb: (_projectId, family) => records.push(family),
        logLiveAppEvidenceUnavailable: family => records.push(`log ${family}`),
      });
      const polling = f.context.pollPsForProject(PROJECT, 1);
      await settle();
      assert.equal(calls.length, 1, 'the poll is waiting for its script file');
      const before = records.length;
      account.change(mode);
      gate.release();
      await polling;
      const started = calls.filter(call => call.startsWith('/usr/bin/osascript'));
      assert.deepEqual(started, mode === 'valid' ? [`/usr/bin/osascript ${script} timeout,encoding`] : [], mode);
      assert.equal(calls.at(-1), 'remove /synthetic/private', 'the private folder is always removed');
      assert.equal(records.length > before, mode === 'valid', 'nothing is recorded or logged after access changed');
      assert.deepEqual(f.logs, []);
    }
  });
}

test('a script caller without a predicate runs as before, and a lapsed one gets a coded cancellation', async () => {
  const f = fixture(), calls = withProductionScriptRunner(f, async () => {});
  const run = options => f.context.runOsascriptInPrivateTemp(() => ({ 'a.js': '' }), 'a.js', options);
  const ran = ['write a.js', '/usr/bin/osascript a.js timeout', 'remove /synthetic/private'];
  await run({ language: 'JavaScript', timeout: 1 });
  assert.deepEqual(calls.splice(0), ran);
  await run({ timeout: 1, isCurrent: () => true });
  assert.deepEqual(calls.splice(0), ran, 'the predicate is not passed to the launcher');
  await assert.rejects(run({ timeout: 1, isCurrent: () => false }), { code: 'CRATE_SCRIPT_CANCELLED' });
  assert.deepEqual(calls, ['write a.js', 'remove /synthetic/private']);
});

for (const [file, event, expected] of [
  [AI, 'change', ['open']],
  [PSD, 'change', ['psd-save']],
  [PSD, 'add', ['open']],
  ...['.pptx', '.key'].flatMap(ext => ['add', 'change'].map(kind => [
    '/synthetic/Deck' + ext, kind, ['open', 'embedded'],
  ])),
]) {
  test('same-millisecond ' + event + ' replay schedules one scan per stage for ' + path.extname(file), async () => {
    const f = fixture({ accepted: [file] });
    const now = f.clock.now();
    const replies = Promise.all([f.emit(event, file), f.emit(event, file)]);
    assert.equal(f.clock.now(), now);
    await f.clock.advance(10000);
    await replies;
    assert.deepEqual(f.kinds(), expected);
    assert.equal(f.state.overlapped, false);
  });
}
