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
    'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT', 'runningSaveScans', 'packageHeldSaveEvents', 'scanOnSaveTimers',
    'scanOnSavePresentationTimers', 'scanOnSaveIllustratorTimers', 'SAVE_SCAN_DEBOUNCE_MS', 'ILLUSTRATOR_SAVE_SCAN_DEBOUNCE_MS',
    'lastUsedPollers', 'LAST_USED_POLL_MS'].map(constant),
  ...['createWatcherCoordinator', 'getWatcherCoordinator', 'activateWatcherCoordinator', 'pauseWatcherCoordinatorForPackage',
    'resumeWatcherCoordinatorAfterPackage', 'cancelWatcherCoordinator', 'flushSaveScansForPackage', 'trackRunningSaveScan',
    'holdSaveEventForPackage', 'replaySaveEventsHeldForPackage', 'clearDeferredWatcherOperations', 'deferWatcherOperation',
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
      sizes: () => [runningSaveScans.size, packageHeldSaveEvents.size, watcherStartupTimers.size, lastUsedPollers.size] };`, context);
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

test('last-used polling reads NUL-delimited Spotlight output and keeps every path exact', async () => {
  const expected = ['/synthetic/Desktop/two  spaces .d/ logo.png', '/synthetic/Desktop/line\nbreak.png',
    '/synthetic/Desktop/ leading/\n/caf\u00e9.psd'];
  const records = [...expected, '', '/synthetic/Desktop/notes.txt', '/synthetic/Desktop/deck.key', '/synthetic/Desktop/trailing.png '];
  const calls = [], staged = [];
  const context = vm.createContext({
    path, Date, Set, console: { error: message => assert.fail(message) },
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
    vm.runInContext(['captureAccountAuthorization', 'pollPsForProject', 'pollLastUsedForProject'].map(fn).join(''), f.context);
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
