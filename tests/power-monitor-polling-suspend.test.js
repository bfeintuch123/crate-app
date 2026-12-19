'use strict';

// Extracts the production background polling & sleep/lock suspension functions
// directly from main.js and exercises them against a deterministic manual clock
// and fake powerMonitor emitter. Establishes timer lifecycle, pause/catch-up,
// overlapping suspend/lock-screen handling, explicit scan preservation, and
// zero-duplicate-timer invariants on Linux/macOS without Electron or live apps.
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const assert = require('./bounded-assert');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function between(start, end) {
  const from = MAIN_SOURCE.indexOf(start);
  assert.ok(from >= 0 && MAIN_SOURCE.indexOf(start, from + 1) < 0, `expected unique start: ${start}`);
  const to = MAIN_SOURCE.indexOf(end, from);
  assert.ok(to > from, `missing end marker: ${end}`);
  return MAIN_SOURCE.slice(from, to + end.length);
}

function fn(name) {
  const prefix = MAIN_SOURCE.includes(`\nasync function ${name}(`) ? `\nasync function ${name}(` : `\nfunction ${name}(`;
  return between(prefix, '\n}\n');
}

function constant(name) {
  return between(`\nconst ${name} = `, ';');
}

const PRODUCTION = [
  constant('watcherStartupTimers'),
  constant('lsofPollers'),
  constant('LSOF_POLL_MS'),
  constant('psPollers'),
  constant('LIVE_APP_REFRESH_INTERVAL_MS'),
  constant('PS_POLL_INTERVAL_MS'),
  constant('lastUsedPollers'),
  constant('LAST_USED_POLL_MS'),
  fn('scheduleWatcherStartupTimer'),
  fn('startLsofPolling'),
  fn('stopLsofPolling'),
  fn('startPsPolling'),
  fn('stopPsPolling'),
  fn('startLastUsedPolling'),
  fn('stopLastUsedPolling'),
  between(
    '\n// --- PR 3: Sleep / Lock-Screen Background Polling Suspension ---',
    '\nfunction installPowerMonitorBackgroundPollingListeners(monitor = powerMonitor) {'
  ).replace(/\nfunction installPowerMonitorBackgroundPollingListeners\(monitor = powerMonitor\) \{$/, ''),
  fn('installPowerMonitorBackgroundPollingListeners'),
].join('\n');

function createManualClock() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map();

  function add(callback, delay, every) {
    const id = ++seq;
    timers.set(id, { id, callback, at: now + Math.max(0, Number(delay) || 0), every });
    return id;
  }

  return {
    now: () => now,
    count: () => timers.size,
    intervals: () => [...timers.values()].filter(t => t.every !== null),
    timeouts: () => [...timers.values()].filter(t => t.every === null),
    setTimeout: (cb, delay) => add(cb, delay, null),
    setInterval: (cb, delay) => add(cb, delay, delay),
    clear: id => { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
      while (true) {
        let next = null;
        for (const entry of timers.values()) {
          if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))) {
            next = entry;
          }
        }
        if (!next) break;
        now = next.at;
        if (next.every !== null) {
          next.at += next.every;
        } else {
          timers.delete(next.id);
        }
        next.callback();
        for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
      }
      now = target;
    },
  };
}

function createHarness() {
  const clock = createManualClock();
  const powerMonitor = new EventEmitter();
  const polls = { lsof: [], ps: [], lastUsed: [], inactivity: [] };
  const psPollerStarting = new Set();
  const illustratorContinuationSnapshots = new Map();
  const psInProgress = new Set();
  const psInProgressEntries = new Map();
  const watchingActivationTokens = new Map();
  const liveAppDiagnosticLogTimestamps = new Map();
  const breadcrumbs = [];
  const noop = () => {};

  const context = vm.createContext({
    Map,
    Set,
    Promise,
    Object,
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clear,
    clearInterval: clock.clear,
    powerMonitor,
    LIVE_APP_INITIAL_REFRESH_DELAY_MS: 2000,
    psPollerStarting,
    illustratorContinuationSnapshots,
    psInProgress,
    psInProgressEntries,
    watchingActivationTokens,
    liveAppDiagnosticLogTimestamps,
    logLiveAppDiagnostic: noop,
    recordLiveAppStatusBreadcrumb: (projectId, family, data) => breadcrumbs.push({ projectId, family, data }),
    clearPsInProgressEntry: id => psInProgressEntries.delete(id),
    pollLsofForProject: (projectId, token) => {
      polls.lsof.push({ projectId, token, at: clock.now() });
      return Promise.resolve({ ok: true });
    },
    pollPsForProject: (projectId, token) => {
      polls.ps.push({ projectId, token, at: clock.now() });
      return Promise.resolve({ ok: true });
    },
    pollLastUsedForProject: (projectId, token) => {
      polls.lastUsed.push({ projectId, token, at: clock.now() });
      return Promise.resolve({ ok: true });
    },
    pollsInactivity: () => {
      polls.inactivity.push({ at: clock.now() });
    },
    inactivityCheckerInterval: null,
  });

  vm.runInContext(`
    ${PRODUCTION}
    function startInactivityChecker() {
      if (typeof inactivityCheckerDesired !== 'undefined') inactivityCheckerDesired = true;
      if (inactivityCheckerInterval) {
        clearInterval(inactivityCheckerInterval);
        inactivityCheckerInterval = null;
      }
      if (typeof isBackgroundPollingSuspended === 'function' && isBackgroundPollingSuspended()) return;
      inactivityCheckerInterval = setInterval(() => {
        pollsInactivity();
      }, 60_000);
    }
    globalThis.api = {
      startLsofPolling,
      stopLsofPolling,
      startPsPolling,
      stopPsPolling,
      startLastUsedPolling,
      stopLastUsedPolling,
      startInactivityChecker,
      suspendBackgroundPolling,
      resumeBackgroundPolling,
      isBackgroundPollingSuspended,
      clearAllActiveBackgroundPollers,
      installPowerMonitorBackgroundPollingListeners,
      state: () => ({
        suspended: isBackgroundPollingSuspended(),
        reasons: [...backgroundPollingSuspendReasons],
        activeProjects: [...activeBackgroundPollers.keys()],
        lsofSize: lsofPollers.size,
        psSize: psPollers.size,
        psStartingSize: psPollerStarting.size,
        lastUsedSize: lastUsedPollers.size,
        startupTimerSize: watcherStartupTimers.size,
        inactivityRunning: Boolean(inactivityCheckerInterval),
      }),
    };
  `, context);

  context.api.installPowerMonitorBackgroundPollingListeners(powerMonitor);
  return {
    api: context.api,
    clock,
    powerMonitor,
    polls,
    breadcrumbs,
    illustratorContinuationSnapshots,
    watchingActivationTokens,
  };
}

test('suspend pauses all background pollers and resume runs one catch-up pass without duplicate timers', async () => {
  const h = createHarness();
  const P = 'proj-a';
  h.watchingActivationTokens.set(P, 11);
  h.illustratorContinuationSnapshots.set(P, { dirty: true });

  h.api.startInactivityChecker();
  h.api.startLsofPolling(P, 11);
  h.api.startPsPolling(P, 11);
  h.api.startLastUsedPolling(P, 11);

  // Run through 10s so all initial delays and first intervals fire normally
  await h.clock.advance(10_000);
  const beforeSuspend = {
    lsof: h.polls.lsof.length,
    ps: h.polls.ps.length,
    lastUsed: h.polls.lastUsed.length,
  };
  assert.ok(beforeSuspend.lsof >= 3, 'lsof should poll while awake');
  assert.ok(beforeSuspend.ps >= 2, 'ps should poll while awake');
  assert.equal(beforeSuspend.lastUsed, 1, 'last-used should fire at 10s');
  assert.equal(h.clock.intervals().length, 4, 'exactly 4 active intervals (lsof, ps, lastUsed, inactivity)');

  // Mac sleeps -> every background timer stops immediately, watch state stays intact
  h.powerMonitor.emit('suspend');
  assert.equal(h.api.isBackgroundPollingSuspended(), true);
  assert.equal(h.clock.count(), 0, 'zero active timers while suspended');
  assert.deepEqual(h.illustratorContinuationSnapshots.get(P), { dirty: true }, 'continuation snapshot preserved');
  assert.equal(h.watchingActivationTokens.get(P), 11, 'activation token preserved');

  // Advance 5 minutes while asleep -> ZERO background polls fire
  await h.clock.advance(300_000);
  assert.equal(h.polls.lsof.length, beforeSuspend.lsof);
  assert.equal(h.polls.ps.length, beforeSuspend.ps);
  assert.equal(h.polls.lastUsed.length, beforeSuspend.lastUsed);
  assert.equal(h.polls.inactivity.length, 0);

  // Mac resumes -> immediate single catch-up per poller + intervals re-armed cleanly
  h.powerMonitor.emit('resume');
  assert.equal(h.api.isBackgroundPollingSuspended(), false);
  assert.equal(h.polls.lsof.length, beforeSuspend.lsof + 1, 'one lsof catch-up on resume');
  assert.equal(h.polls.ps.length, beforeSuspend.ps + 1, 'one ps catch-up on resume');
  assert.equal(h.polls.lastUsed.length, beforeSuspend.lastUsed + 1, 'one last-used catch-up on resume');
  assert.equal(h.clock.intervals().length, 4, 'still exactly 4 intervals, zero duplicates');

  // Calling resume again while already active is a strict no-op (no duplicate timers or extra catch-ups)
  h.powerMonitor.emit('resume');
  assert.equal(h.polls.lsof.length, beforeSuspend.lsof + 1);
  assert.equal(h.polls.ps.length, beforeSuspend.ps + 1);
  assert.equal(h.polls.lastUsed.length, beforeSuspend.lastUsed + 1);
  assert.equal(h.clock.intervals().length, 4);

  // Next 10s interval ticks fire at normal cadence (3 lsof ticks, 1 ps tick, 1 last-used tick)
  await h.clock.advance(10_000);
  assert.equal(h.polls.lsof.length, beforeSuspend.lsof + 1 + 3);
  assert.equal(h.polls.ps.length, beforeSuspend.ps + 1 + 1);
  assert.equal(h.polls.lastUsed.length, beforeSuspend.lastUsed + 1 + 1);
  assert.equal(h.clock.intervals().length, 4);
});

test('overlapping lock-screen and suspend stay paused until both clear, then resume once with zero duplicate timers', async () => {
  const h = createHarness();
  const P = 'proj-overlap';
  h.api.startLsofPolling(P, 21);
  h.api.startPsPolling(P, 21);
  h.api.startLastUsedPolling(P, 21);
  await h.clock.advance(10_000);

  const baselineLsof = h.polls.lsof.length;
  const baselinePs = h.polls.ps.length;
  const baselineLastUsed = h.polls.lastUsed.length;

  // Order 1: lock-screen -> suspend -> duplicate lock-screen -> resume (still locked!) -> unlock-screen
  h.powerMonitor.emit('lock-screen');
  h.powerMonitor.emit('suspend');
  h.powerMonitor.emit('lock-screen');
  assert.deepEqual(Array.from(h.api.state().reasons).sort(), ['lock-screen', 'suspend']);
  assert.equal(h.clock.count(), 0);

  // Resume from sleep while screen is still locked -> MUST stay suspended
  h.powerMonitor.emit('resume');
  assert.equal(h.api.isBackgroundPollingSuspended(), true);
  assert.deepEqual(Array.from(h.api.state().reasons), ['lock-screen']);
  assert.equal(h.clock.count(), 0);
  await h.clock.advance(60_000);
  assert.equal(h.polls.lsof.length, baselineLsof);
  assert.equal(h.polls.ps.length, baselinePs);
  assert.equal(h.polls.lastUsed.length, baselineLastUsed);

  // Screen unlocks -> now all reasons are clear, single catch-up + 3 intervals
  h.powerMonitor.emit('unlock-screen');
  assert.equal(h.api.isBackgroundPollingSuspended(), false);
  assert.equal(h.polls.lsof.length, baselineLsof + 1);
  assert.equal(h.polls.ps.length, baselinePs + 1);
  assert.equal(h.polls.lastUsed.length, baselineLastUsed + 1);
  assert.equal(h.clock.intervals().length, 3);

  // Order 2: suspend -> lock-screen -> unlock-screen (still asleep!) -> resume
  const midLsof = h.polls.lsof.length;
  h.powerMonitor.emit('suspend');
  h.powerMonitor.emit('lock-screen');
  h.powerMonitor.emit('unlock-screen');
  assert.equal(h.api.isBackgroundPollingSuspended(), true);
  assert.deepEqual(Array.from(h.api.state().reasons), ['suspend']);
  await h.clock.advance(30_000);
  assert.equal(h.polls.lsof.length, midLsof);

  h.powerMonitor.emit('resume');
  assert.equal(h.api.isBackgroundPollingSuspended(), false);
  assert.equal(h.polls.lsof.length, midLsof + 1);
  assert.equal(h.clock.intervals().length, 3);
});

test('pausing during startup delays clears pending startup timers cleanly and resumes without stale psPollerStarting', async () => {
  const h = createHarness();
  const P = 'proj-startup';
  h.api.startLsofPolling(P, 31);
  h.api.startPsPolling(P, 31);
  h.api.startLastUsedPolling(P, 31);

  // Advance only 100ms (before lsof 500ms, live-app 2000ms, and last-used 10000ms startup timers fire)
  await h.clock.advance(100);
  assert.equal(h.polls.lsof.length, 0);
  assert.equal(h.polls.ps.length, 0);
  assert.equal(h.polls.lastUsed.length, 0);
  assert.equal(h.api.state().startupTimerSize, 3);
  assert.equal(h.api.state().psStartingSize, 1);

  h.powerMonitor.emit('lock-screen');
  assert.equal(h.clock.count(), 0, 'all startup and interval timers cleared on lock');
  assert.equal(h.api.state().startupTimerSize, 0);
  assert.equal(h.api.state().psStartingSize, 0, 'psPollerStarting cleared so resume is not blocked');

  await h.clock.advance(60_000);
  assert.equal(h.polls.lsof.length, 0);
  assert.equal(h.polls.ps.length, 0);
  assert.equal(h.polls.lastUsed.length, 0);

  h.powerMonitor.emit('unlock-screen');
  assert.equal(h.polls.lsof.length, 1);
  assert.equal(h.polls.ps.length, 1);
  assert.equal(h.polls.lastUsed.length, 1);
  assert.equal(h.clock.intervals().length, 3);
});

test('projects started while suspended wait for wake/unlock; projects stopped or cleared while suspended never revive', async () => {
  const h = createHarness();
  const P1 = 'proj-stopped-while-locked';
  const P2 = 'proj-started-while-locked';
  const P3 = 'proj-wiped-while-locked';

  h.api.startLsofPolling(P1, 1);
  h.api.startPsPolling(P1, 1);
  h.api.startLastUsedPolling(P1, 1);
  h.api.startLsofPolling(P3, 3);

  h.powerMonitor.emit('lock-screen');
  assert.equal(h.clock.count(), 0);

  // Stop P1 while locked
  h.api.stopLsofPolling(P1);
  h.api.stopPsPolling(P1);
  h.api.stopLastUsedPolling(P1);

  // Start P2 twice while locked (must not arm timers or duplicate registrations)
  h.api.startLsofPolling(P2, 2);
  h.api.startLsofPolling(P2, 2);
  h.api.startPsPolling(P2, 2);
  h.api.startPsPolling(P2, 2);
  h.api.startLastUsedPolling(P2, 2);
  h.api.startLastUsedPolling(P2, 2);
  assert.equal(h.clock.count(), 0);

  // Unlock -> P2 starts & catches up, P3 resumes, stopped P1 NEVER revives
  h.powerMonitor.emit('unlock-screen');
  assert.deepEqual(h.polls.lsof.map(e => e.projectId).sort(), [P2, P3]);
  assert.deepEqual(h.polls.ps.map(e => e.projectId), [P2]);
  assert.deepEqual(h.polls.lastUsed.map(e => e.projectId), [P2]);
  assert.equal(h.clock.intervals().length, 4, 'P2 has 3 intervals + P3 has 1 lsof interval');

  // Account wipe / quit while suspended clears all registrations so next unlock revives nothing
  h.powerMonitor.emit('suspend');
  h.api.clearAllActiveBackgroundPollers();
  h.powerMonitor.emit('resume');
  assert.equal(h.clock.count(), 0);
});

test('explicit scan/package polls remain runnable while suspended and battery events are not hooked', async () => {
  const h = createHarness();
  const P = 'proj-explicit';
  h.api.startLsofPolling(P, 55);
  h.api.startPsPolling(P, 55);

  // Verify battery events are NOT registered on powerMonitor (out of scope)
  assert.deepEqual(
    h.powerMonitor.eventNames().sort(),
    ['lock-screen', 'resume', 'suspend', 'unlock-screen']
  );

  // Installing listeners twice is idempotent (no duplicate listeners)
  assert.equal(h.api.installPowerMonitorBackgroundPollingListeners(h.powerMonitor), false);
  assert.equal(h.powerMonitor.listenerCount('suspend'), 1);
  assert.equal(h.powerMonitor.listenerCount('resume'), 1);
  assert.equal(h.powerMonitor.listenerCount('lock-screen'), 1);
  assert.equal(h.powerMonitor.listenerCount('unlock-screen'), 1);

  // While suspended, explicit direct poll calls (e.g. pre-package drain or direct manual admission)
  // still run without being gated by isBackgroundPollingSuspended(), while the periodic pollPsForProject
  // wrapper rechecks suspension after awaiting any in-flight manual admission refresh (Round 2 B1).
  h.powerMonitor.emit('suspend');
  assert.equal(h.clock.count(), 0);
  const pollLsofSrc = fn('pollLsofForProject');
  const pollPsSrc = fn('pollPsForProject');
  const pollLastUsedSrc = fn('pollLastUsedForProject');
  assert.equal(pollLsofSrc.includes('isBackgroundPollingSuspended'), false);
  assert.equal(pollPsSrc.includes('isBackgroundPollingSuspended'), true);
  assert.equal(pollLastUsedSrc.includes('isBackgroundPollingSuspended'), false);

  // Verify production startInactivityChecker guards against duplicate intervals and honors suspension
  const inactivitySrc = fn('startInactivityChecker');
  assert.equal(inactivitySrc.includes('inactivityCheckerDesired = true'), true);
  assert.equal(inactivitySrc.includes('clearInterval(inactivityCheckerInterval)'), true);
  assert.equal(inactivitySrc.includes('isBackgroundPollingSuspended()'), true);

  // Verify main.js wiring installs sleep/lock listeners alongside existing Figma resume listener
  assert.equal(MAIN_SOURCE.includes("powerMonitor.on('resume', rearmFigmaChecksAfterResume)"), true);
  assert.equal(MAIN_SOURCE.includes('installPowerMonitorBackgroundPollingListeners(powerMonitor)'), true);
  assert.equal(MAIN_SOURCE.includes("'on-battery'"), false, 'must not alter battery policy');
  assert.equal(MAIN_SOURCE.includes("'on-ac'"), false, 'must not alter battery policy');
});

const COORDINATOR_PRODUCTION = [
  ...[
    'PRIMARY_DESIGN_EXTENSIONS',
    'LSOF_IMAGE_EXTENSIONS',
    'SCAN_ON_OPEN_EXTENSIONS',
    'watcherCoordinators',
    'watcherStartupTimers',
    'watcherDeferredOperations',
    'watcherDeferredTimers',
    'BACKGROUND_WATCHER_BUDGET_MS',
    'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
    'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT',
    'runningSaveScans',
    'heldSaveEvents',
    'heldSaveRetryTimers',
    'HELD_SAVE_RETRY_MS',
    'scanOnSaveTimers',
    'scanOnSavePresentationTimers',
    'scanOnSaveIllustratorTimers',
    'lsofPollers',
    'lsofInProgress',
    'lsofIdleWaiters',
    'designAppRunningCache',
    'LSOF_POLL_MS',
    'psPollers',
    'LIVE_APP_REFRESH_INTERVAL_MS',
    'PS_POLL_INTERVAL_MS',
    'psInProgress',
    'psInProgressEntries',
    'lastUsedPollers',
    'LAST_USED_POLL_MS',
    'NATIVE_LAST_USED_SETTLE_MS',
    'NATIVE_LAST_USED_RETRY_MS',
    'MAX_NATIVE_LAST_USED_PATHS',
  ].map(constant),
  ...[
    'createWatcherCoordinator',
    'getWatcherCoordinator',
    'activateWatcherCoordinator',
    'pauseWatcherCoordinatorForPackage',
    'resumeWatcherCoordinatorAfterPackage',
    'cancelWatcherCoordinator',
    'flushSaveScansForPackage',
    'trackRunningSaveScan',
    'holdSaveEvent',
    'scheduleHeldSaveRetry',
    'replayHeldSaveEvents',
    'clearHeldSaveEvents',
    'clearDeferredWatcherOperations',
    'deferWatcherOperation',
    'scheduleDeferredWatcherOperation',
    'scheduleWatcherStartupTimer',
    'runBackgroundWatcherOperation',
    'captureAccountAuthorization',
    'captureAccountCurrent',
    'isActiveWatchingProject',
    'waitForLsofIdle',
    'finishLsofPoll',
    'createPsInProgressEntry',
    'clearPsInProgressEntry',
    'clearAllPsInProgressEntries',
    'pollLsofForProjectCore',
    'pollLsofForProject',
    'startLsofPolling',
    'stopLsofPolling',
    'pollPsForProject',
    'startPsPolling',
    'stopPsPolling',
    'pollLastUsedForProjectCore',
    'pollLastUsedForProject',
    'createNativeLastUsedIntake',
    'startLastUsedPolling',
    'stopLastUsedPolling',
    'stopWatching',
  ].map(fn),
  between(
    '\n// --- PR 3: Sleep / Lock-Screen Background Polling Suspension ---',
    '\nfunction installPowerMonitorBackgroundPollingListeners(monitor = powerMonitor) {'
  ).replace(/\nfunction installPowerMonitorBackgroundPollingListeners\(monitor = powerMonitor\) \{$/, ''),
  fn('installPowerMonitorBackgroundPollingListeners'),
].join('\n');

const settleMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
};

function createGate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

function createProductionCoordinatorHarness(projectId = 'proj-coord', activationToken = 101, options = {}) {
  const clock = createManualClock();
  const powerMonitor = new EventEmitter();
  const account = { allowed: true, generation: 1, identity: 'account-a' };
  const accountSession = {
    get generation() { return account.generation; },
    canUseWorkspace: () => account.allowed,
    snapshot: () => ({ identity: account.identity ? { id: account.identity } : null }),
  };

  const watchStartedAt = clock.now() - 10_000;
  const projects = [{
    id: projectId,
    status: 'watching',
    watchStartedAt,
    files: [],
    pendingFiles: [],
    workingSourceLocators: options.workingSourceLocators || null,
  }];
  const staged = [];
  const calls = {
    psCore: [],
    mdfind: [],
    getRunningPids: [],
    lsofShell: [],
    refreshLocators: [],
  };

  let pidResponder = (cb) => cb([], new Map());
  let psCoreResponder = async () => {};
  let mdfindResponder = async () => ({ stdout: Buffer.from('') });
  let locatorRefreshResponder = async (_id, _paths, isCurrent) => {
    return typeof isCurrent === 'function' ? isCurrent() : true;
  };

  const noop = () => {};
  const context = vm.createContext({
    Map,
    Set,
    Promise,
    Object,
    Array,
    Buffer,
    Date: Object.assign(function (...args) {
      return args.length === 0 ? new Date(clock.now()) : new Date(...args);
    }, { now: () => clock.now() }),
    path,
    os: { homedir: () => '/Users/test' },
    fs: { existsSync: () => true },
    console: { log: noop, warn: noop, error: noop },
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clear,
    clearInterval: clock.clear,
    powerMonitor,
    accountSession,
    store: null,
    LIVE_APP_INITIAL_REFRESH_DELAY_MS: 500,
    psPollerStarting: new Set(),
    illustratorContinuationSnapshots: new Map(),
    watchingActivationTokens: new Map([[projectId, activationToken]]),
    liveAppDiagnosticLogTimestamps: new Map(),
    acceptedSourceWatchSubscriptions: new Map(),
    watchers: new Map(),
    lastFileActivity: new Map(),
    inactivityNotified: new Set(),
    scannedDesignFiles: new Map(),
    designFilePids: new Map(),
    assetBaselineScans: new Map(),
    figmaFirstImportIntents: new Map(),
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add', PENDING: 'pending' },
    OBSERVER_KINDS: { SPOTLIGHT_LAST_USED: 'spotlight-last-used' },
    getProjects: () => projects,
    getProjectByIdFast: id => projects.find(p => p.id === id) || null,
    getFreshActiveWatchingProject: (id, token) => (
      context.isActiveWatchingProject(id, token) ? projects.find(p => p.id === id) || null : null
    ),
    appendICloudWorkspaceScanDirs: dirs => dirs,
    normalizeTrackedFilePath: value => (typeof value === 'string' ? value.trim().toLowerCase() : ''),
    getNormalizedPathSet: files => new Set((files || []).map(f => String(f.path || '').trim().toLowerCase())),
    getKnownPackageOutputPaths: () => new Set(),
    isAutoCaptureExcludedPath: () => false,
    deduplicateFiles: files => files,
    createLiveObservedFileStageIndex: () => ({}),
    updateLiveObservedFileStageIndex: idx => idx,
    stageLiveObservedFile: (proj, file) => {
      proj.pendingFiles.push(file);
      staged.push({ projectId: proj.id, path: file.path, name: file.name, source: file.source });
      return { changed: true, decision: 'pending' };
    },
    mutateProject: (id, mutate) => {
      const proj = projects.find(p => p.id === id);
      if (!proj) return null;
      return mutate(proj);
    },
    recordSessionObservedFile: noop,
    sendProjectFileStateToRenderer: noop,
    clearIllustratorContinuationSnapshot: noop,
    clearCurrentSessionFilesystemEvidence: noop,
    logLiveAppDiagnostic: noop,
    recordLiveAppStatusBreadcrumb: noop,
    closeExistingAssetsNotifications: noop,
    closeNeedsSaveNotifications: noop,
    dropFigmaInitialSnapshotGate: noop,
    discardFigmaFirstImportRun: noop,
    stopFigmaPolling: noop,
    cancelPendingSaveScans: noop,
    canUseNativeProcessWatcher: () => Boolean(options.nativeWatcherBridge),
    nativeWatcherBridge: options.nativeWatcherBridge || null,
    getNativeOpenFileExtensions: () => [],
    canUseHardenedProcessFallback: () => false,
    refreshWorkingSourceLocators: async (id, filePaths, isCurrent) => {
      const entry = { projectId: id, filePaths: [...filePaths], at: clock.now(), isCurrent };
      calls.refreshLocators.push(entry);
      return locatorRefreshResponder(id, filePaths, isCurrent);
    },
    getRunningDesignAppPids: (cb) => {
      calls.getRunningPids.push({ at: clock.now() });
      return pidResponder(cb);
    },
    exec: (cmd, _opts, cb) => {
      calls.lsofShell.push({ cmd, at: clock.now() });
      cb(null, '');
    },
    execFileAsync: async (bin, args) => {
      calls.mdfind.push({ bin, args, at: clock.now() });
      return mdfindResponder(bin, args);
    },
    invokePsCoreResponder: (id, token, watcherGeneration, accountCurrent) => {
      calls.psCore.push({ projectId: id, token, watcherGeneration, at: clock.now(), accountOk: accountCurrent() });
      return psCoreResponder(id, token, watcherGeneration, accountCurrent);
    },
  });

  vm.runInContext(`
    ${COORDINATOR_PRODUCTION}
    async function pollPsForProjectCore(id, token = null, watcherGeneration = null, accountCurrent = captureAccountCurrent()) {
      if (psInProgress.has(id)) return;
      if (!accountCurrent() || !isActiveWatchingProject(id, token)) return;
      psInProgress.add(id);
      if (!isBackgroundPollingSuspended()) {
        consumePendingWakeCatchUp(id, 'ps', token, getBackgroundPollingWakeEpoch());
      }
      const entry = createPsInProgressEntry(token);
      psInProgressEntries.set(id, entry);
      try {
        return await invokePsCoreResponder(id, token, watcherGeneration, accountCurrent);
      } finally {
        if (!psInProgressEntries.has(id) || psInProgressEntries.get(id) === entry) {
          psInProgress.delete(id);
        }
        clearPsInProgressEntry(id, entry);
        entry.settle();
        schedulePendingWakeCatchUp(id, 'ps');
      }
    }
    globalThis.api = {
      getWatcherCoordinator,
      activateWatcherCoordinator,
      pauseWatcherCoordinatorForPackage,
      resumeWatcherCoordinatorAfterPackage,
      cancelWatcherCoordinator,
      runBackgroundWatcherOperation,
      startLsofPolling,
      stopLsofPolling,
      pollLsofForProject,
      startPsPolling,
      stopPsPolling,
      pollPsForProjectCore,
      pollPsForProject,
      startLastUsedPolling,
      stopLastUsedPolling,
      pollLastUsedForProject,
      createNativeLastUsedIntake,
      stopWatching,
      suspendBackgroundPolling,
      resumeBackgroundPolling,
      isBackgroundPollingSuspended,
      isDesignAppEligibilityPendingWake,
      clearAllActiveBackgroundPollers,
      installPowerMonitorBackgroundPollingListeners,
      designAppRunningCache,
      watchingActivationTokens,
      lsofInProgress,
      psInProgress,
      pendingWakeCatchUps,
      state: () => ({
        suspended: isBackgroundPollingSuspended(),
        reasons: [...backgroundPollingSuspendReasons],
        lsofSize: lsofPollers.size,
        psSize: psPollers.size,
        lastUsedSize: lastUsedPollers.size,
        pendingCatchUps: [...pendingWakeCatchUps.entries()].map(([id, o]) => [id, Object.keys(o)]),
        pendingEligibility: [...designAppEligibilityPendingWake.keys()],
      }),
    };
  `, context);

  context.api.installPowerMonitorBackgroundPollingListeners(powerMonitor);
  context.api.activateWatcherCoordinator(projectId);

  return {
    api: context.api,
    clock,
    powerMonitor,
    account,
    projects,
    staged,
    calls,
    setPidResponder: fnResponder => { pidResponder = fnResponder; },
    setPsCoreResponder: fnResponder => { psCoreResponder = fnResponder; },
    setMdfindResponder: fnResponder => { mdfindResponder = fnResponder; },
    setLocatorRefreshResponder: fnResponder => { locatorRefreshResponder = fnResponder; },
  };
}

test('B1: deferred periodic live-app and last-used coordinator polls do not start while locked; save and explicit ops still run', async () => {
  const P = 'proj-b1';
  const TOKEN = 101;
  const h = createProductionCoordinatorHarness(P, TOKEN);
  h.api.designAppRunningCache.set(P, true);
  h.api.startLsofPolling(P, TOKEN);
  h.api.startPsPolling(P, TOKEN);
  h.api.startLastUsedPolling(P, TOKEN);

  // Hold the real coordinator ticket with a save event.
  const ticketGate = createGate();
  const ranOps = [];
  const heldTicket = h.api.runBackgroundWatcherOperation(P, 'chokidar-add', async () => {
    ranOps.push('held-chokidar-add');
    await ticketGate.promise;
    return { admitted: true };
  }, { operationKey: '/users/test/desktop/source.psd' });

  // Queue periodic live-app & last-used polls AND another save event behind the held ticket.
  const deferredPsBeforeLock = h.api.pollPsForProject(P, TOKEN);
  const deferredLastUsedBeforeLock = h.api.pollLastUsedForProject(P, TOKEN);
  const deferredSaveBeforeLock = h.api.runBackgroundWatcherOperation(P, 'chokidar-change', async () => {
    ranOps.push('deferred-chokidar-change');
    return { admitted: true };
  }, { operationKey: '/users/test/desktop/other.psd', awaitDeferred: true });

  const queuedKinds = Array.from(h.api.getWatcherCoordinator(P).snapshot(P).pendingKinds);
  assert.deepEqual(queuedKinds, ['live-app', 'last-used', 'chokidar-change']);

  // Lock screen while the ticket is held.
  h.powerMonitor.emit('lock-screen');
  assert.equal(h.api.isBackgroundPollingSuspended(), true);
  assert.deepEqual({ ...(await deferredPsBeforeLock) }, { skipped: true, reason: 'background-polling-suspended' });
  assert.deepEqual({ ...(await deferredLastUsedBeforeLock) }, { skipped: true, reason: 'coordinator-deferred' });
  assert.deepEqual(Array.from(h.api.getWatcherCoordinator(P).snapshot(P).pendingKinds), ['chokidar-change']);

  // Even if periodic polls are queued AFTER lock while the ticket is still held,
  // scheduleDeferredWatcherOperation must skip them when the ticket releases.
  const deferredPsDuringLock = h.api.pollPsForProject(P, TOKEN);
  const deferredLastUsedDuringLock = h.api.pollLastUsedForProject(P, TOKEN);
  assert.deepEqual({ ...(await deferredLastUsedDuringLock) }, { skipped: true, reason: 'coordinator-deferred' });

  // Release the held ticket while still locked.
  ticketGate.release();
  await heldTicket;
  await h.clock.advance(50);
  await settleMicrotasks();

  assert.deepEqual({ ...(await deferredPsDuringLock) }, { skipped: true, reason: 'background-polling-suspended' });
  assert.deepEqual({ ...(await deferredSaveBeforeLock) }, { admitted: true });
  assert.equal(h.calls.psCore.length, 0, 'periodic live-app core must not start while locked');
  assert.equal(h.calls.mdfind.length, 0, 'periodic last-used mdfind must not start while locked');
  assert.deepEqual(ranOps, ['held-chokidar-add', 'deferred-chokidar-change'], 'save events still drain while locked');

  // Explicit/manual operations (explicit initial lsof snapshot & package drain) still run while locked.
  const explicitResult = await h.api.runBackgroundWatcherOperation(P, 'lsof', async () => {
    ranOps.push('explicit-lsof-snapshot');
    return { ok: true };
  });
  assert.deepEqual(explicitResult, { ok: true });
  const drained = await h.api.pauseWatcherCoordinatorForPackage(P);
  assert.equal(drained, true);
  h.api.resumeWatcherCoordinatorAfterPackage(P);
  assert.equal(ranOps.includes('explicit-lsof-snapshot'), true);
});

test('B2: wake catch-up is retained behind pre-sleep lsof, pre-sleep live-app ticket, and active Package scan with zero duplicate timers', async () => {
  // (a) Resume while pre-sleep lsof is still running
  {
    const P = 'proj-b2-lsof';
    const TOKEN = 201;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const pidCallbacks = [];
    h.setPidResponder(cb => { pidCallbacks.push(cb); });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(pidCallbacks.length, 1, 'pre-sleep lsof started');
    assert.equal(h.api.lsofInProgress.has(P), true);

    h.powerMonitor.emit('lock-screen');
    assert.equal(h.clock.count(), 0);

    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(pidCallbacks.length, 1, 'cannot overlap pre-sleep lsof while still running');
    assert.equal(h.clock.intervals().length, 3, 'exactly 3 re-armed intervals');
    assert.equal(h.calls.mdfind.length, 0, 'mdfind waits for fresh post-wake process inventory');

    // Complete pre-sleep lsof with stale pre-sleep PIDs: must NOT satisfy fresh wake eligibility,
    // and must immediately dispatch exactly one fresh post-wake lsof catch-up.
    pidCallbacks[0]([999], new Map([[999, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.api.isDesignAppEligibilityPendingWake(P), true, 'pre-sleep PIDs cannot clear wake eligibility');
    assert.equal(h.calls.mdfind.length, 0, 'mdfind still waits for fresh post-wake lsof');
    assert.equal(pidCallbacks.length, 2, 'exactly one fresh post-wake lsof dispatched after pre-sleep lsof completes');

    // Resolve fresh post-wake lsof with active design app -> eligibility resolves and mdfind catch-up runs once.
    pidCallbacks[1]([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.api.isDesignAppEligibilityPendingWake(P), false);
    assert.equal(h.api.designAppRunningCache.get(P), true);
    assert.equal(h.calls.mdfind.length, 1, 'exactly one post-wake last-used catch-up after fresh eligibility');
    assert.equal(h.clock.intervals().length, 3, 'still exactly 3 intervals, zero duplicates');
  }

  // (b) Resume while pre-sleep live-app coordinator ticket is still running
  {
    const P = 'proj-b2-ps';
    const TOKEN = 202;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    h.setPidResponder(cb => cb([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']])));
    const preSleepPsGate = createGate();
    let psInvocation = 0;
    h.setPsCoreResponder(async () => {
      psInvocation += 1;
      if (psInvocation === 1) await preSleepPsGate.promise;
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'pre-sleep live-app ticket running');
    assert.equal(h.api.getWatcherCoordinator(P).snapshot(P).runningKind, 'live-app');

    h.powerMonitor.emit('suspend');
    assert.equal(h.clock.count(), 0);
    h.powerMonitor.emit('resume');
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'post-wake live-app waits behind running pre-sleep ticket');
    assert.equal(h.calls.mdfind.length, 0, 'post-wake last-used waits behind running coordinator ticket');
    assert.equal(h.clock.intervals().length, 3, 'exactly 3 intervals');

    // Even if the live-app interval ticks while the pre-sleep ticket is still running
    // (causing coordinator coalescing and overdue backoff), the wake catch-up obligation
    // is NOT lost: once the pre-sleep ticket finishes and coordinator backoff clears,
    // exactly one fresh post-wake live-app and last-used run.
    await h.clock.advance(10_000);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    // Release pre-sleep live-app ticket -> advances past 1000ms overdue backoff and runs
    // exactly one fresh post-wake live-app catch-up without duplicate timers.
    preSleepPsGate.release();
    await h.clock.advance(1100);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 2, 'exactly one fresh post-wake live-app ran after pre-sleep ticket finished');
    assert.equal(h.calls.mdfind.length, 1, 'post-wake last-used ran after coordinator freed');
    assert.equal(h.clock.intervals().length, 3, 'zero duplicate intervals');
  }

  // (b2) Resume while pre-sleep live-app ticket is still running within budget -> dispatches immediately on finish
  {
    const P = 'proj-b2-ps-immediate';
    const TOKEN = 204;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    h.setPidResponder(cb => cb([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']])));
    const preSleepPsGate = createGate();
    let psInvocation = 0;
    h.setPsCoreResponder(async () => {
      psInvocation += 1;
      if (psInvocation === 1) await preSleepPsGate.promise;
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    preSleepPsGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 2, 'fresh post-wake live-app dispatches immediately when pre-sleep ticket finishes in budget');
    assert.equal(h.calls.mdfind.length, 1, 'post-wake last-used dispatches right after live-app frees coordinator');
    assert.equal(h.clock.intervals().length, 3, 'zero duplicate intervals');
  }

  // (c) Resume while Package scan is active
  {
    const P = 'proj-b2-package';
    const TOKEN = 203;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    h.setPidResponder(cb => cb([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']])));

    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(10_000);
    await settleMicrotasks();

    const beforeLock = {
      lsof: h.calls.getRunningPids.length,
      ps: h.calls.psCore.length,
      mdfind: h.calls.mdfind.length,
    };

    const drained = await h.api.pauseWatcherCoordinatorForPackage(P);
    assert.equal(drained, true);

    h.powerMonitor.emit('lock-screen');
    assert.equal(h.clock.count(), 0);
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();

    // Nothing runs while Package scan owns the coordinator.
    assert.equal(h.calls.getRunningPids.length, beforeLock.lsof);
    assert.equal(h.calls.psCore.length, beforeLock.ps);
    assert.equal(h.calls.mdfind.length, beforeLock.mdfind);
    assert.equal(h.clock.intervals().length, 3);

    // Ending the Package scan dispatches exactly one fresh post-wake catch-up per poller.
    h.api.resumeWatcherCoordinatorAfterPackage(P);
    await settleMicrotasks();
    assert.equal(h.calls.getRunningPids.length, beforeLock.lsof + 1, 'one fresh post-wake lsof after Package scan');
    assert.equal(h.calls.psCore.length, beforeLock.ps + 1, 'one fresh post-wake ps after Package scan');
    assert.equal(h.calls.mdfind.length, beforeLock.mdfind + 1, 'one fresh post-wake last-used after Package scan');
    assert.equal(h.clock.intervals().length, 3, 'still exactly 3 intervals, zero duplicates');
  }
});

test('B2 lifecycle: stop, project replacement, deletion, account retirement, delete-all, and quit discard pending wake catch-ups', async () => {
  // 1. stopWatching (also used by project delete & switch) discards pending catch-ups behind Package scan
  {
    const P = 'proj-b2-stop';
    const TOKEN = 301;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    h.setPidResponder(cb => cb([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']])));
    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.api.pauseWatcherCoordinatorForPackage(P);

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(h.api.pendingWakeCatchUps.has(P), true);

    h.api.stopWatching(P);
    assert.equal(h.api.pendingWakeCatchUps.has(P), false);
    h.api.resumeWatcherCoordinatorAfterPackage(P);
    await settleMicrotasks();
    assert.equal(h.calls.getRunningPids.length, 0);
    assert.equal(h.calls.psCore.length, 0);
    assert.equal(h.calls.mdfind.length, 0);
    assert.equal(h.clock.count(), 0);
  }

  // 2. Project replacement (new activation token) discards pending catch-up bound to old token
  {
    const P = 'proj-b2-replace';
    const TOKEN = 302;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const pidCallbacks = [];
    h.setPidResponder(cb => { pidCallbacks.push(cb); });
    h.api.startLsofPolling(P, TOKEN);
    await h.clock.advance(500);
    assert.equal(pidCallbacks.length, 1);

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(h.api.pendingWakeCatchUps.has(P), true);

    // Replace activation token before pre-sleep lsof finishes.
    h.api.watchingActivationTokens.set(P, TOKEN + 1);
    pidCallbacks[0]([], new Map());
    await settleMicrotasks();
    assert.equal(pidCallbacks.length, 1, 'old-activation wake catch-up must not run after replacement');
    assert.equal(h.api.pendingWakeCatchUps.has(P), false);
  }

  // 3. Account retirement discards pending catch-up behind in-flight pre-sleep live-app ticket
  {
    const P = 'proj-b2-account';
    const TOKEN = 303;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const psGate = createGate();
    h.setPsCoreResponder(() => psGate.promise);
    h.api.startPsPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    h.powerMonitor.emit('suspend');
    h.powerMonitor.emit('resume');
    await settleMicrotasks();
    assert.equal(h.api.pendingWakeCatchUps.has(P), true);

    // Retire account before pre-sleep live-app finishes.
    h.account.allowed = false;
    h.account.generation += 1;
    psGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'retired-account wake catch-up must not dispatch');
    assert.equal(h.api.pendingWakeCatchUps.has(P), false);
  }

  // 4. Delete-all / quit clears all active pollers and pending wake catch-ups
  {
    const P = 'proj-b2-quit';
    const TOKEN = 304;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    h.setPidResponder(cb => cb([1234], new Map([[1234, '/Applications/Adobe Photoshop.app']])));
    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.api.pauseWatcherCoordinatorForPackage(P);

    h.powerMonitor.emit('suspend');
    h.powerMonitor.emit('resume');
    await settleMicrotasks();
    assert.equal(h.api.pendingWakeCatchUps.has(P), true);

    h.api.clearAllActiveBackgroundPollers();
    h.api.resumeWatcherCoordinatorAfterPackage(P);
    await settleMicrotasks();
    assert.equal(h.calls.getRunningPids.length, 0);
    assert.equal(h.calls.psCore.length, 0);
    assert.equal(h.calls.mdfind.length, 0);
    assert.equal(h.api.pendingWakeCatchUps.size, 0);
  }
});

test('B3 stale-true: lock invalidates design-app eligibility so native intake cannot stage while locked and mdfind waits for fresh post-wake process inventory', async () => {
  const P = 'proj-b3-stale-true';
  const TOKEN = 401;
  const h = createProductionCoordinatorHarness(P, TOKEN);
  const pidCallbacks = [];
  h.setPidResponder(cb => { pidCallbacks.push(cb); });

  h.api.startLsofPolling(P, TOKEN);
  h.api.startLastUsedPolling(P, TOKEN);
  await h.clock.advance(500);
  assert.equal(pidCallbacks.length, 1);

  // Awake: establish fresh designAppRunningCache = true.
  pidCallbacks[0]([501], new Map([[501, '/Applications/Adobe Photoshop.app']]));
  await settleMicrotasks();
  assert.equal(h.api.designAppRunningCache.get(P), true);

  const onLastUsed = h.api.createNativeLastUsedIntake(
    P,
    TOKEN,
    () => true,
    () => h.account.allowed && h.api.watchingActivationTokens.get(P) === TOKEN
  );

  // Lock screen -> stale-true is invalidated immediately.
  h.powerMonitor.emit('lock-screen');
  assert.equal(h.api.designAppRunningCache.get(P), undefined);
  assert.equal(h.api.isDesignAppEligibilityPendingWake(P), true);

  // Native last-used observation arriving while locked must NOT stage and must NOT arm timers.
  onLastUsed('/Users/test/Desktop/locked-touch.png', h.clock.now());
  assert.equal(h.clock.count(), 0, 'zero timers while locked');
  await h.clock.advance(10_000);
  await settleMicrotasks();
  assert.deepEqual(h.staged, [], 'stale-true must never stage native observations while locked');
  assert.equal(h.calls.mdfind.length, 0, 'no mdfind while locked');

  // Unlock -> fresh post-wake lsof starts, but mdfind and native staging MUST wait until it returns.
  h.powerMonitor.emit('unlock-screen');
  await settleMicrotasks();
  assert.equal(pidCallbacks.length, 2, 'fresh post-wake lsof started');
  assert.equal(h.calls.mdfind.length, 0, 'mdfind must wait for fresh process inventory on unlock');
  assert.deepEqual(h.staged, [], 'native intake must wait for fresh process inventory on unlock');

  // Fresh post-wake process inventory confirms design app quit -> discard held native observation & skip mdfind.
  pidCallbacks[1]([], new Map());
  await settleMicrotasks();
  await h.clock.advance(1000);
  await settleMicrotasks();
  assert.equal(h.api.designAppRunningCache.get(P), false);
  assert.equal(h.api.isDesignAppEligibilityPendingWake(P), false);
  assert.deepEqual(h.staged, [], 'held native observation discarded when fresh post-wake eligibility is false');
  assert.equal(h.calls.mdfind.length, 0, 'mdfind must not fire when fresh post-wake eligibility is false');
});

test('B3 stale-false: bounded native observations around wake are preserved until fresh process eligibility resolves and obey account/activation/stop fences', async () => {
  // 1. Stale-false preserves bounded native observations around wake, evaluates them once fresh eligibility resolves true,
  //    and dispatches mdfind catch-up only after fresh eligibility resolves.
  {
    const P = 'proj-b3-stale-false';
    const TOKEN = 501;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const pidCallbacks = [];
    h.setPidResponder(cb => { pidCallbacks.push(cb); });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    assert.equal(pidCallbacks.length, 1);

    // Establish stale-false before lock.
    pidCallbacks[0]([], new Map());
    await settleMicrotasks();
    assert.equal(h.api.designAppRunningCache.get(P), false);

    const onLastUsed = h.api.createNativeLastUsedIntake(
      P,
      TOKEN,
      () => true,
      () => h.account.allowed && h.api.watchingActivationTokens.get(P) === TOKEN
    );

    // Lock, then unlock (fresh post-wake process inventory still pending).
    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(pidCallbacks.length, 2, 'fresh post-wake lsof started');
    assert.equal(h.api.isDesignAppEligibilityPendingWake(P), true);
    assert.equal(h.calls.mdfind.length, 0, 'mdfind waits for fresh process eligibility');

    // Deliver 300 native observations around wake before fresh lsof resolves -> bounded to 256 (oldest evicted).
    const now = h.clock.now();
    for (let i = 0; i < 300; i++) {
      onLastUsed(`/Users/test/Desktop/wake-${i}.png`, now + i);
    }
    await settleMicrotasks();
    assert.deepEqual(h.staged, [], 'still waiting for fresh post-wake eligibility');
    assert.equal(h.calls.mdfind.length, 0, 'still no mdfind before fresh eligibility');

    // Fresh post-wake lsof confirms Photoshop is running -> preserved 256 observations stage, then mdfind runs.
    pidCallbacks[1]([777], new Map([[777, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.api.designAppRunningCache.get(P), true);
    assert.equal(h.api.isDesignAppEligibilityPendingWake(P), false);
    assert.equal(h.staged.length, 256, 'bounded native observations preserved and evaluated after fresh eligibility');
    assert.equal(h.staged[0].name, 'wake-44.png', 'oldest overflow observations evicted cleanly');
    assert.equal(h.staged[255].name, 'wake-299.png');
    assert.equal(h.calls.mdfind.length, 1, 'Spotlight catch-up ran after fresh eligibility resolved');
  }

  // 2. Account change/retirement, stopWatching, and clearAllActiveBackgroundPollers (delete-all/quit) clear buffered observations
  for (const mode of ['account-retire', 'activation-change', 'stop', 'clear-all']) {
    const P = `proj-b3-fence-${mode}`;
    const TOKEN = 510;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const pidCallbacks = [];
    h.setPidResponder(cb => { pidCallbacks.push(cb); });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    pidCallbacks[0]([], new Map());
    await settleMicrotasks();

    const onLastUsed = h.api.createNativeLastUsedIntake(
      P,
      TOKEN,
      () => true,
      () => h.account.allowed && h.api.watchingActivationTokens.get(P) === TOKEN
    );

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();

    onLastUsed('/Users/test/Desktop/fenced.png', h.clock.now());
    assert.deepEqual(h.staged, []);

    if (mode === 'account-retire') {
      h.account.identity = 'account-b';
      h.account.generation += 1;
    } else if (mode === 'activation-change') {
      h.api.watchingActivationTokens.set(P, TOKEN + 1);
    } else if (mode === 'stop') {
      h.api.stopWatching(P);
    } else if (mode === 'clear-all') {
      h.api.clearAllActiveBackgroundPollers();
    }

    pidCallbacks[1]([888], new Map([[888, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    await h.clock.advance(1000);
    await settleMicrotasks();
    assert.deepEqual(h.staged, [], `${mode} must prevent buffered wake observations from staging`);
  }
});

test('Round 2 B1: periodic live-app poll awaiting activeEntry.wait() behind direct manual admission does not start while locked', async () => {
  const P = 'proj-r2-b1';
  const TOKEN = 601;
  const h = createProductionCoordinatorHarness(P, TOKEN);
  const manualGate = createGate();

  h.setPsCoreResponder(async () => {
    if (h.calls.psCore.length === 1) await manualGate.promise;
  });

  // 1. Direct manual Illustrator admission refresh enters pollPsForProjectCore directly (no coordinator ticket).
  const manualRefresh = h.api.pollPsForProjectCore(P, TOKEN, null, () => true);
  await settleMicrotasks();
  assert.equal(h.calls.psCore.length, 1, 'direct manual admission started');
  assert.equal(h.api.psInProgress.has(P), true);

  // 2. Periodic live-app startup poll fires at 500ms, acquires a coordinator ticket, and suspends on activeEntry.wait().
  h.api.startPsPolling(P, TOKEN);
  await h.clock.advance(500);
  await settleMicrotasks();
  assert.equal(h.calls.psCore.length, 1, 'periodic poll waiting behind active manual refresh');

  // 3. Screen locks while periodic poll holds ticket and awaits activeEntry.wait().
  h.powerMonitor.emit('lock-screen');
  assert.equal(h.api.isBackgroundPollingSuspended(), true);

  // 4. Manual refresh completes -> periodic wrapper must recheck suspension and NOT enter pollPsForProjectCore.
  manualGate.release();
  await manualRefresh;
  await settleMicrotasks();
  assert.equal(h.calls.psCore.length, 1, 'periodic live-app core must not start while locked after activeEntry.wait()');

  // 5. Direct manual admission path remains preserved while locked.
  await h.api.pollPsForProjectCore(P, TOKEN, null, () => true);
  assert.equal(h.calls.psCore.length, 2, 'direct manual admission path remains allowed while locked');
});

test('Round 2 B2: coordinator backoff followed by Package preserves wake catch-up until actual core admission for both live-app and Spotlight', async () => {
  // Case A: Overdue pre-sleep live-app ticket released after wake triggers 1s backoff; Package runs during backoff -> fresh live-app catch-up runs after Package + backoff.
  {
    const P = 'proj-r2-b2-ps';
    const TOKEN = 610;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const preSleepGate = createGate();

    h.setPsCoreResponder(async () => {
      if (h.calls.psCore.length === 1) await preSleepGate.promise;
    });

    h.api.startPsPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'pre-sleep live-app running');

    h.powerMonitor.emit('lock-screen');
    await h.clock.advance(3000); // exceeds BACKGROUND_WATCHER_BUDGET_MS (2500ms) -> 1000ms backoff on finish
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();

    // Release overdue pre-sleep live-app ticket -> coordinator enters 1000ms backoff.
    preSleepGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'still in coordinator backoff');
    assert.ok(h.api.getWatcherCoordinator(P).snapshot(P).backoffUntil > h.clock.now());

    // Package starts and completes during backoff (clearing deferred queue and backoff).
    const drained = await h.api.pauseWatcherCoordinatorForPackage(P);
    assert.equal(drained, true);
    await h.clock.advance(200);
    h.api.resumeWatcherCoordinatorAfterPackage(P);
    await settleMicrotasks();
    // Obligation was retained across backoff + Package invalidation and dispatched cleanly once Package ended.
    assert.equal(h.calls.psCore.length, 2, 'fresh live-app wake catch-up ran after Package during backoff');
    assert.equal(h.api.state().pendingCatchUps.length, 0, 'obligation consumed upon actual core admission');
  }

  // Case A2: Overdue pre-sleep live-app ticket released after wake triggers 1s backoff with NO Package -> backoff retry timer dispatches catch-up once backoff expires.
  {
    const P = 'proj-r2-b2-ps-backoff-only';
    const TOKEN = 612;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const preSleepGate = createGate();

    h.setPsCoreResponder(async () => {
      if (h.calls.psCore.length === 1) await preSleepGate.promise;
    });

    h.api.startPsPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    h.powerMonitor.emit('lock-screen');
    await h.clock.advance(3000);
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();

    preSleepGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'still waiting out 1000ms coordinator backoff');

    await h.clock.advance(900);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'does not fire before backoff expires');

    await h.clock.advance(150);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 2, 'backoff retry timer dispatches retained live-app catch-up on expiry');
    assert.equal(h.api.state().pendingCatchUps.length, 0);
  }

  // Case B: Wake live-app runs >2.5s (triggering 1s backoff); Package runs during backoff -> fresh Spotlight mdfind runs after Package + backoff.
  {
    const P = 'proj-r2-b2-lu';
    const TOKEN = 611;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const pidCallbacks = [];
    const wakePsGate = createGate();

    h.setPidResponder(cb => { pidCallbacks.push(cb); });
    h.setPsCoreResponder(async () => {
      if (h.calls.psCore.length === 2) await wakePsGate.promise;
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startPsPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    pidCallbacks[0]([501], new Map([[501, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1);

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 2, 'wake live-app started');

    // Resolve fresh post-wake eligibility true while wake live-app is running.
    pidCallbacks[1]([501], new Map([[501, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.api.designAppRunningCache.get(P), true);
    assert.equal(h.calls.mdfind.length, 0, 'Spotlight waiting behind wake live-app');

    // Wake live-app exceeds 2500ms budget -> 1000ms coordinator backoff upon completion.
    await h.clock.advance(2600);
    wakePsGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.mdfind.length, 0, 'Spotlight deferred by backoff');

    // Package starts and completes during backoff (clearing deferred queue).
    const drained = await h.api.pauseWatcherCoordinatorForPackage(P);
    assert.equal(drained, true);
    await h.clock.advance(200);
    h.api.resumeWatcherCoordinatorAfterPackage(P);
    await settleMicrotasks();

    // Advance past remaining backoff (still well before the 10s regular last-used interval).
    await h.clock.advance(900);
    await settleMicrotasks();
    assert.equal(h.calls.mdfind.length, 1, 'fresh Spotlight wake catch-up ran after Package + backoff');
    assert.equal(h.api.state().pendingCatchUps.length, 0, 'Spotlight obligation consumed upon actual core admission');
  }
});

test('Round 2 B3a: resumeBackgroundPolling clears nativeWatcherBridge 500ms snapshot cache (both stale directions and pending promise)', async () => {
  const nativeBridge = require('../parsers/native-watcher-bridge');

  async function runScenario({ initialApps, postUnlockApps, holdInitialPromise = false }) {
    const P = `proj-r2-b3a-${initialApps.length}-${postUnlockApps.length}-${holdInitialPromise ? 'pending' : 'cached'}`;
    const TOKEN = 620;
    let helperCalls = 0;
    let currentApps = initialApps;
    const pendingGate = createGate();

    const fakeClient = {
      runningApps: async () => {
        helperCalls += 1;
        if (holdInitialPromise && helperCalls === 1) {
          await pendingGate.promise;
        }
        return { apps: currentApps };
      },
    };

    const bridgeAdapter = {
      clearNativeProcessSnapshot: () => nativeBridge.clearNativeProcessSnapshot({ client: fakeClient }),
      getNativeRunningDesignApps: (keywords, timeoutMs) =>
        nativeBridge.getNativeRunningDesignApps(keywords, timeoutMs, { client: fakeClient }),
      pollNativeOpenFilesPartial: async () => null,
    };

    const h = createProductionCoordinatorHarness(P, TOKEN, { nativeWatcherBridge: bridgeAdapter });
    h.setPidResponder((cb) => {
      bridgeAdapter.getNativeRunningDesignApps(['Photoshop'], 3000)
        .then(
          res => cb(res.pids, res.pidToCmd),
          () => cb([], new Map())
        );
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    const onLastUsed = h.api.createNativeLastUsedIntake(
      P,
      TOKEN,
      () => true,
      () => h.account.allowed && h.api.watchingActivationTokens.get(P) === TOKEN
    );

    // Lock screen before populating pre-unlock native snapshot cache.
    h.powerMonitor.emit('lock-screen');
    onLastUsed('/Users/test/Desktop/wake-native.png', h.clock.now());

    // Simulate a Package or permitted process inquiry populating the 500ms native snapshot cache immediately before unlock.
    // Use the default Date.now clock (matching getNativeRunningDesignApps) so a stale cache hit would occur without eviction.
    const preUnlockQuery = nativeBridge.getNativeProcessSnapshot(3000, { client: fakeClient });
    if (!holdInitialPromise) {
      await preUnlockQuery;
      // Control check: without eviction, a second immediate query reuses the cached snapshot (still 1 helper call).
      await bridgeAdapter.getNativeRunningDesignApps(['Photoshop'], 3000);
    } else {
      await settleMicrotasks();
    }
    assert.equal(helperCalls, 1, 'pre-unlock query populated native bridge cache and reused it before unlock');

    // Change real app state and unlock within the 500ms TTL window.
    currentApps = postUnlockApps;
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();

    if (holdInitialPromise) {
      pendingGate.release();
      await preUnlockQuery;
      await settleMicrotasks();
    }

    await h.clock.advance(1000);
    await settleMicrotasks();
    nativeBridge.clearNativeProcessSnapshot({ client: fakeClient });
    return {
      helperCalls,
      eligible: h.api.designAppRunningCache.get(P),
      stagedCount: h.staged.length,
      mdfindCount: h.calls.mdfind.length,
    };
  }

  const photoshop = [{ pid: 901, command: '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app/Contents/MacOS/Adobe Photoshop 2026' }];

  // Direction 1: Stale-true cached before unlock, app stopped at unlock -> fresh query runs, 0 staged, 0 mdfind.
  const staleTrue = await runScenario({ initialApps: photoshop, postUnlockApps: [] });
  assert.equal(staleTrue.helperCalls, 2, 'wake must bypass pre-unlock cached snapshot');
  assert.equal(staleTrue.eligible, false);
  assert.equal(staleTrue.stagedCount, 0);
  assert.equal(staleTrue.mdfindCount, 0);

  // Direction 2: Stale-false cached before unlock, app running at unlock -> fresh query runs, native observation staged + mdfind runs.
  const staleFalse = await runScenario({ initialApps: [], postUnlockApps: photoshop });
  assert.equal(staleFalse.helperCalls, 2, 'wake must bypass pre-unlock empty snapshot');
  assert.equal(staleFalse.eligible, true);
  assert.equal(staleFalse.stagedCount, 1);
  assert.equal(staleFalse.mdfindCount, 1);

  // Direction 3: Pending pre-unlock snapshot promise evicted on unlock -> wake starts a fresh inventory request instead of reusing the pre-unlock promise.
  const pendingEvicted = await runScenario({ initialApps: photoshop, postUnlockApps: [], holdInitialPromise: true });
  assert.equal(pendingEvicted.helperCalls, 2, 'wake must evict pending pre-unlock snapshot promise');
  assert.equal(pendingEvicted.eligible, false);
  assert.equal(pendingEvicted.stagedCount, 0);
  assert.equal(pendingEvicted.mdfindCount, 0);
});

test('Round 2 B3b: pre-lock in-flight mdfind returning after unlock + fresh false eligibility never mutates locators or stages files', async () => {
  // Case 1: mdfind held across lock -> unlock -> fresh false eligibility
  {
    const P = 'proj-r2-b3b-mdfind';
    const TOKEN = 630;
    const h = createProductionCoordinatorHarness(P, TOKEN, { workingSourceLocators: true });
    const pidCallbacks = [];
    const mdfindGate = createGate();

    h.setPidResponder(cb => { pidCallbacks.push(cb); });
    h.setMdfindResponder(async () => {
      await mdfindGate.promise;
      return { stdout: Buffer.from('/Users/test/Desktop/delayed-prelock.png\0') };
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    pidCallbacks[0]([701], new Map([[701, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();
    assert.equal(h.api.designAppRunningCache.get(P), true);

    // Start periodic Spotlight query before lock.
    const inFlightSpotlight = h.api.pollLastUsedForProject(P, TOKEN);
    await settleMicrotasks();
    assert.equal(h.calls.mdfind.length, 1, 'pre-lock mdfind started');

    // Lock, unlock, and resolve fresh post-wake lsof to false (design app closed).
    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(pidCallbacks.length, 2, 'fresh post-wake lsof started');
    pidCallbacks[1]([], new Map());
    await settleMicrotasks();
    assert.equal(h.api.designAppRunningCache.get(P), false);
    assert.equal(h.api.isDesignAppEligibilityPendingWake(P), false);

    // Now pre-lock mdfind returns a synthetic PNG -> must NOT refresh locators and must NOT stage.
    mdfindGate.release();
    await inFlightSpotlight;
    await settleMicrotasks();
    assert.equal(h.calls.refreshLocators.length, 0, 'stale pre-lock mdfind must not enter locator refresh');
    assert.deepEqual(h.staged, [], 'stale pre-lock mdfind must not stage files after fresh eligibility resolved false');
  }

  // Case 2: mdfind returned before lock, locator refresh held across lock -> unlock -> fresh false eligibility
  {
    const P = 'proj-r2-b3b-locator';
    const TOKEN = 631;
    const h = createProductionCoordinatorHarness(P, TOKEN, { workingSourceLocators: true });
    const pidCallbacks = [];
    const locatorGate = createGate();
    let predicateDuringRefresh = null;

    h.setPidResponder(cb => { pidCallbacks.push(cb); });
    h.setMdfindResponder(async () => ({ stdout: Buffer.from('/Users/test/Desktop/locator-prelock.png\0') }));
    h.setLocatorRefreshResponder(async (_id, _paths, isCurrent) => {
      await locatorGate.promise;
      predicateDuringRefresh = isCurrent();
    });

    h.api.startLsofPolling(P, TOKEN);
    h.api.startLastUsedPolling(P, TOKEN);
    await h.clock.advance(500);
    pidCallbacks[0]([702], new Map([[702, '/Applications/Adobe Photoshop.app']]));
    await settleMicrotasks();

    const inFlightSpotlight = h.api.pollLastUsedForProject(P, TOKEN);
    await settleMicrotasks();
    assert.equal(h.calls.refreshLocators.length, 1, 'locator refresh started before lock');

    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    pidCallbacks[1]([], new Map());
    await settleMicrotasks();

    locatorGate.release();
    await inFlightSpotlight;
    await settleMicrotasks();
    assert.equal(predicateDuringRefresh, false, 'locator refresh predicate must reject stale wake epoch / false eligibility');
    assert.deepEqual(h.staged, [], 'stale Spotlight must not stage after locator refresh completes');
  }
});

test('Round 3 B4: persistent getProjectByIdFast throw in production pollPsForProjectCore bounds wake retries and preserves event-loop progress', async () => {
  const P = 'proj-r3-b4';
  const TOKEN = 701;
  const clock = createManualClock();
  const powerMonitor = new EventEmitter();
  const account = { allowed: true, generation: 1, identity: 'account-a' };
  const accountSession = {
    get generation() { return account.generation; },
    canUseWorkspace: () => account.allowed,
    snapshot: () => ({ identity: { id: account.identity } }),
  };

  let readAttempts = 0;
  let safetyCapHit = false;
  let shouldThrowRead = false;
  let operationErrors = 0;
  const noop = () => {};
  const projectRecord = { id: P, status: 'watching', watchStartedAt: clock.now() - 5000, files: [], pendingFiles: [] };

  const PROD_B4_SOURCE = [
    ...[
      'watcherCoordinators',
      'watcherStartupTimers',
      'watcherDeferredOperations',
      'watcherDeferredTimers',
      'BACKGROUND_WATCHER_BUDGET_MS',
      'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
      'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT',
      'runningSaveScans',
      'heldSaveEvents',
      'heldSaveRetryTimers',
      'HELD_SAVE_RETRY_MS',
      'scanOnSaveTimers',
      'scanOnSavePresentationTimers',
      'scanOnSaveIllustratorTimers',
      'lsofPollers',
      'lsofInProgress',
      'lsofIdleWaiters',
      'designAppRunningCache',
      'LSOF_POLL_MS',
      'psPollers',
      'LIVE_APP_REFRESH_INTERVAL_MS',
      'PS_POLL_INTERVAL_MS',
      'psInProgress',
      'psInProgressEntries',
      'lastUsedPollers',
      'LAST_USED_POLL_MS',
    ].map(constant),
    ...[
      'createWatcherCoordinator',
      'getWatcherCoordinator',
      'activateWatcherCoordinator',
      'pauseWatcherCoordinatorForPackage',
      'resumeWatcherCoordinatorAfterPackage',
      'cancelWatcherCoordinator',
      'flushSaveScansForPackage',
      'clearHeldSaveEvents',
      'replayHeldSaveEvents',
      'clearDeferredWatcherOperations',
      'deferWatcherOperation',
      'scheduleDeferredWatcherOperation',
      'scheduleWatcherStartupTimer',
      'runBackgroundWatcherOperation',
      'captureAccountAuthorization',
      'captureAccountCurrent',
      'isActiveWatchingProject',
      'createPsInProgressEntry',
      'clearPsInProgressEntry',
      'clearAllPsInProgressEntries',
      'pollPsForProjectCore',
      'pollPsForProject',
      'startPsPolling',
      'stopPsPolling',
    ].map(fn),
    between(
      '\n// --- PR 3: Sleep / Lock-Screen Background Polling Suspension ---',
      '\nfunction installPowerMonitorBackgroundPollingListeners(monitor = powerMonitor) {'
    ).replace(/\nfunction installPowerMonitorBackgroundPollingListeners\(monitor = powerMonitor\) \{$/, ''),
    fn('installPowerMonitorBackgroundPollingListeners'),
  ].join('\n');

  const ctx = vm.createContext({
    Map,
    Set,
    WeakMap,
    Promise,
    Object,
    Array,
    Error,
    Date: Object.assign(function (...args) {
      return args.length === 0 ? new Date(clock.now()) : new Date(...args);
    }, { now: () => clock.now() }),
    console: {
      log: noop,
      warn: noop,
      error: (msg) => {
        if (typeof msg === 'string' && msg.includes('operation-error')) operationErrors += 1;
      },
    },
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clear,
    clearInterval: clock.clear,
    powerMonitor,
    accountSession,
    store: undefined,
    verifiedLiveAppStatuses: new WeakMap(),
    LIVE_APP_INITIAL_REFRESH_DELAY_MS: 500,
    psPollerStarting: new Set(),
    illustratorContinuationSnapshots: new Map(),
    watchingActivationTokens: new Map([[P, TOKEN]]),
    liveAppDiagnosticLogTimestamps: new Map(),
    getProjects: () => [projectRecord],
    getProjectByIdFast: () => {
      readAttempts += 1;
      if (readAttempts > 50) {
        safetyCapHit = true;
        return null; // non-throwing breaker so a spin regression cannot be masked by coordinator catch
      }
      if (shouldThrowRead) throw new Error('SQLITE_BUSY: synthetic normalization write failure');
      return null; // harmless no-op when healthy during setup
    },
    clearIllustratorContinuationSnapshot: noop,
    clearCurrentSessionFilesystemEvidence: noop,
    logLiveAppDiagnostic: noop,
    recordLiveAppStatusBreadcrumb: noop,
    waitForLsofIdle: async () => {},
  });

  vm.runInContext(`
    ${PROD_B4_SOURCE}
    globalThis.b4 = {
      activateWatcherCoordinator,
      runBackgroundWatcherOperation,
      startPsPolling,
      installPowerMonitorBackgroundPollingListeners,
      pendingWakeCatchUps,
    };
  `, ctx);

  ctx.b4.installPowerMonitorBackgroundPollingListeners(powerMonitor);
  ctx.b4.activateWatcherCoordinator(P);

  // Register live-app poller and hold an unrelated coordinator ticket across lock -> unlock.
  const holdGate = createGate();
  ctx.b4.startPsPolling(P, TOKEN);
  const heldTicket = ctx.b4.runBackgroundWatcherOperation(P, 'chokidar-change', async () => {
    await holdGate.promise;
  }, { operationKey: 'chokidar-change:/tmp/a.psd' });

  powerMonitor.emit('lock-screen');
  shouldThrowRead = true;
  powerMonitor.emit('unlock-screen');

  // While coordinator ticket is held, obligation stays retained (genuine deferral preserved).
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readAttempts, 0, 'deferred behind held ticket');
  assert.equal(ctx.b4.pendingWakeCatchUps.has(P), true, 'obligation retained during genuine deferral');

  // Release ticket -> production pollPsForProjectCore is admitted, consumes wake obligation before getProjectByIdFast throws,
  // and does NOT spin in an unbounded microtask retry loop.
  holdGate.release();
  await heldTicket;

  let immediateFired = false;
  await new Promise(resolve => setImmediate(() => { immediateFired = true; resolve(); }));
  await settleMicrotasks();

  assert.equal(immediateFired, true, 'event loop progressed without microtask starvation');
  assert.equal(safetyCapHit, false, 'non-throwing safety cap must not be hit');
  assert.equal(readAttempts, 1, 'persistent getProjectByIdFast failure attempted exactly once on wake');
  assert.equal(operationErrors, 1, 'logged single operation-error without spinning');
  assert.equal(ctx.b4.pendingWakeCatchUps.has(P), false, 'obligation cleared after admitted attempt threw');
});

test('Round 4 B5: poller-scoped admission identity + activationToken fence preserves post-wake catch-up on pre-lock failure and bounds pre-consume throws', async () => {
  // Verify generic runBackgroundWatcherOperation catch no longer performs unconditional wake deletion.
  assert.equal(
    fn('runBackgroundWatcherOperation').includes('deletePendingWakeCatchUp'),
    false,
    'generic coordinator catch must not unconditionally delete wake obligations'
  );

  // Case 1 (B5): Failing pre-lock periodic live-app poll finishing after unlock preserves post-wake obligation and executes exactly one fresh post-wake catch-up.
  {
    const P = 'proj-r4-b5-prelock';
    const TOKEN = 801;
    const h = createProductionCoordinatorHarness(P, TOKEN);
    const preLockGate = createGate();

    h.setPsCoreResponder(async () => {
      if (h.calls.psCore.length === 1) {
        await preLockGate.promise;
        // Simulate an error escaping pollPsForProjectCore (e.g. failing getFreshActiveWatchingProject reread inside catch at main.js:28148).
        throw new Error('SQLITE_BUSY: pre-lock reread failed inside catch');
      }
    });

    h.api.startPsPolling(P, TOKEN);
    await h.clock.advance(500);
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 1, 'pre-lock periodic live-app poll started');

    // Lock and unlock while pre-lock poll is still running -> creates fresh post-wake obligation behind the running ticket.
    h.powerMonitor.emit('lock-screen');
    h.powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(h.api.pendingWakeCatchUps.has(P), true, 'post-wake obligation queued behind running pre-lock poll');

    // Old pre-lock poll rejects out of pollPsForProjectCore into pollPsForProject catch -> must NOT erase newer post-wake obligation.
    preLockGate.release();
    await settleMicrotasks();
    assert.equal(h.calls.psCore.length, 2, 'exactly one fresh post-wake live-app catch-up executed after pre-lock failure');
    assert.equal(h.api.pendingWakeCatchUps.has(P), false, 'post-wake obligation consumed by the fresh catch-up');
  }

  // Case 2 (Fenced catch branch — throw BEFORE pollPsForProjectCore consumption):
  // A wake-admitted pollPsForProject awaits activeEntry.wait() and then throws in isActiveWatchingProject before core runs ->
  // fenced catch clears the admitted obligation so it does NOT spin and event loop progresses.
  {
    const P = 'proj-r4-b5-preconsume';
    const TOKEN = 802;
    const clock = createManualClock();
    const powerMonitor = new EventEmitter();
    const account = { allowed: true, generation: 1, identity: 'account-a' };
    const accountSession = {
      get generation() { return account.generation; },
      canUseWorkspace: () => account.allowed,
      snapshot: () => ({ identity: { id: account.identity } }),
    };

    let watchChecks = 0;
    let shouldThrowWatchCheck = false;
    let safetyCapHit = false;
    let coreCalls = 0;
    const noop = () => {};

    const ctx = vm.createContext({
      Map,
      Set,
      Promise,
      Object,
      Array,
      Error,
      Date: Object.assign(function (...args) {
        return args.length === 0 ? new Date(clock.now()) : new Date(...args);
      }, { now: () => clock.now() }),
      console: { log: noop, warn: noop, error: noop },
      setTimeout: clock.setTimeout,
      setInterval: clock.setInterval,
      clearTimeout: clock.clear,
      clearInterval: clock.clear,
      powerMonitor,
      accountSession,
      store: undefined,
      LIVE_APP_INITIAL_REFRESH_DELAY_MS: 500,
      psPollerStarting: new Set(),
      illustratorContinuationSnapshots: new Map(),
      watchingActivationTokens: new Map([[P, TOKEN]]),
      liveAppDiagnosticLogTimestamps: new Map(),
      getProjects: () => {
        watchChecks += 1;
        if (watchChecks > 50) {
          safetyCapHit = true;
          return [];
        }
        if (shouldThrowWatchCheck) throw new Error('SQLITE_BUSY: getProjects failed before core admission');
        return [{ id: P, status: 'watching', watchStartedAt: clock.now() - 5000, files: [], pendingFiles: [] }];
      },
      clearIllustratorContinuationSnapshot: noop,
      clearCurrentSessionFilesystemEvidence: noop,
      logLiveAppDiagnostic: noop,
      recordLiveAppStatusBreadcrumb: noop,
      waitForLsofIdle: async () => {},
      onCoreCall: () => { coreCalls += 1; },
    });

    const PRECONSUME_SRC = [
      ...[
        'watcherCoordinators',
        'watcherStartupTimers',
        'watcherDeferredOperations',
        'watcherDeferredTimers',
        'BACKGROUND_WATCHER_BUDGET_MS',
        'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
        'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT',
        'runningSaveScans',
        'heldSaveEvents',
        'heldSaveRetryTimers',
        'HELD_SAVE_RETRY_MS',
        'scanOnSaveTimers',
        'scanOnSavePresentationTimers',
        'scanOnSaveIllustratorTimers',
        'lsofPollers',
        'lsofInProgress',
        'lsofIdleWaiters',
        'designAppRunningCache',
        'LSOF_POLL_MS',
        'psPollers',
        'LIVE_APP_REFRESH_INTERVAL_MS',
        'PS_POLL_INTERVAL_MS',
        'psInProgress',
        'psInProgressEntries',
        'lastUsedPollers',
        'LAST_USED_POLL_MS',
      ].map(constant),
      ...[
        'createWatcherCoordinator',
        'getWatcherCoordinator',
        'activateWatcherCoordinator',
        'clearHeldSaveEvents',
        'clearDeferredWatcherOperations',
        'deferWatcherOperation',
        'scheduleDeferredWatcherOperation',
        'scheduleWatcherStartupTimer',
        'runBackgroundWatcherOperation',
        'captureAccountAuthorization',
        'captureAccountCurrent',
        'isActiveWatchingProject',
        'createPsInProgressEntry',
        'clearPsInProgressEntry',
        'clearAllPsInProgressEntries',
        'pollPsForProject',
        'startPsPolling',
        'stopPsPolling',
      ].map(fn),
      between(
        '\n// --- PR 3: Sleep / Lock-Screen Background Polling Suspension ---',
        '\nfunction installPowerMonitorBackgroundPollingListeners(monitor = powerMonitor) {'
      ).replace(/\nfunction installPowerMonitorBackgroundPollingListeners\(monitor = powerMonitor\) \{$/, ''),
      fn('installPowerMonitorBackgroundPollingListeners'),
    ].join('\n');

    vm.runInContext(`
      ${PRECONSUME_SRC}
      async function pollPsForProjectCore() { onCoreCall(); }
      globalThis.pc = {
        activateWatcherCoordinator,
        createPsInProgressEntry,
        clearPsInProgressEntry,
        psInProgressEntries,
        pollPsForProject,
        startPsPolling,
        installPowerMonitorBackgroundPollingListeners,
        pendingWakeCatchUps,
      };
    `, ctx);

    ctx.pc.installPowerMonitorBackgroundPollingListeners(powerMonitor);
    ctx.pc.activateWatcherCoordinator(P);
    ctx.pc.startPsPolling(P, TOKEN);

    // Seed an activeEntry (without psInProgress) so the wake-admitted pollPsForProject enters activeEntry.wait()
    // and then hits isActiveWatchingProject() before pollPsForProjectCore can run.
    const waitEntry = ctx.pc.createPsInProgressEntry(TOKEN);
    ctx.pc.psInProgressEntries.set(P, waitEntry);

    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    assert.equal(ctx.pc.pendingWakeCatchUps.has(P), true, 'wake obligation admitted into pollPsForProject awaiting activeEntry');

    // Now make getProjects/isActiveWatchingProject throw before pollPsForProjectCore runs, and settle activeEntry.
    shouldThrowWatchCheck = true;
    ctx.pc.clearPsInProgressEntry(P, waitEntry);
    waitEntry.settle();

    let immediateFired = false;
    await new Promise(resolve => setImmediate(() => { immediateFired = true; resolve(); }));
    await settleMicrotasks();

    assert.equal(immediateFired, true, 'event loop progressed without microtask starvation');
    assert.equal(safetyCapHit, false, 'non-throwing safety cap must not be hit');
    assert.equal(coreCalls, 0, 'threw before pollPsForProjectCore was reached');
    assert.equal(ctx.pc.pendingWakeCatchUps.has(P), false, 'fenced catch cleared the admitted obligation on pre-consume throw');
  }

  // Case 3 (Activation-token isolation — actual throw from stale activation):
  // A stale-activation pollPsForProject(P, OLD_TOKEN) that actually throws while a newer activation's wake obligation (NEW_TOKEN) exists
  // must NOT delete the newer activation's obligation.
  {
    const P = 'proj-r4-b5-token';
    const OLD_TOKEN = 810;
    const NEW_TOKEN = 811;
    const clock = createManualClock();
    const powerMonitor = new EventEmitter();
    const account = { allowed: true, generation: 1, identity: 'account-a' };
    const accountSession = {
      get generation() { return account.generation; },
      canUseWorkspace: () => account.allowed,
      snapshot: () => ({ identity: { id: account.identity } }),
    };

    let staleThrew = false;
    const coreTokens = [];
    const noop = () => {};

    const TOKEN_SRC = [
      ...[
        'watcherCoordinators',
        'watcherStartupTimers',
        'watcherDeferredOperations',
        'watcherDeferredTimers',
        'BACKGROUND_WATCHER_BUDGET_MS',
        'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
        'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT',
        'runningSaveScans',
        'heldSaveEvents',
        'heldSaveRetryTimers',
        'HELD_SAVE_RETRY_MS',
        'scanOnSaveTimers',
        'scanOnSavePresentationTimers',
        'scanOnSaveIllustratorTimers',
        'lsofPollers',
        'lsofInProgress',
        'lsofIdleWaiters',
        'designAppRunningCache',
        'LSOF_POLL_MS',
        'psPollers',
        'LIVE_APP_REFRESH_INTERVAL_MS',
        'PS_POLL_INTERVAL_MS',
        'psInProgress',
        'psInProgressEntries',
        'lastUsedPollers',
        'LAST_USED_POLL_MS',
      ].map(constant),
      ...[
        'createWatcherCoordinator',
        'getWatcherCoordinator',
        'activateWatcherCoordinator',
        'clearHeldSaveEvents',
        'clearDeferredWatcherOperations',
        'deferWatcherOperation',
        'scheduleDeferredWatcherOperation',
        'scheduleWatcherStartupTimer',
        'runBackgroundWatcherOperation',
        'captureAccountAuthorization',
        'captureAccountCurrent',
        'isActiveWatchingProject',
        'createPsInProgressEntry',
        'clearPsInProgressEntry',
        'clearAllPsInProgressEntries',
        'pollPsForProject',
        'startPsPolling',
        'stopPsPolling',
      ].map(fn),
      between(
        '\n// --- PR 3: Sleep / Lock-Screen Background Polling Suspension ---',
        '\nfunction installPowerMonitorBackgroundPollingListeners(monitor = powerMonitor) {'
      ).replace(/\nfunction installPowerMonitorBackgroundPollingListeners\(monitor = powerMonitor\) \{$/, ''),
      fn('installPowerMonitorBackgroundPollingListeners'),
    ].join('\n');

    const ctx = vm.createContext({
      Map,
      Set,
      Promise,
      Object,
      Array,
      Error,
      Date: Object.assign(function (...args) {
        return args.length === 0 ? new Date(clock.now()) : new Date(...args);
      }, { now: () => clock.now() }),
      console: { log: noop, warn: noop, error: noop },
      setTimeout: clock.setTimeout,
      setInterval: clock.setInterval,
      clearTimeout: clock.clear,
      clearInterval: clock.clear,
      powerMonitor,
      accountSession,
      store: undefined,
      LIVE_APP_INITIAL_REFRESH_DELAY_MS: 500,
      psPollerStarting: new Set(),
      illustratorContinuationSnapshots: new Map(),
      watchingActivationTokens: new Map([[P, NEW_TOKEN]]),
      liveAppDiagnosticLogTimestamps: new Map(),
      getProjects: () => [{ id: P, status: 'watching', watchStartedAt: clock.now() - 5000, files: [], pendingFiles: [] }],
      clearIllustratorContinuationSnapshot: noop,
      clearCurrentSessionFilesystemEvidence: noop,
      logLiveAppDiagnostic: noop,
      recordLiveAppStatusBreadcrumb: noop,
      waitForLsofIdle: async () => {},
      onCoreRun: (token) => {
        coreTokens.push(token);
        if (token === OLD_TOKEN) {
          staleThrew = true;
          throw new Error('stale activation poll threw');
        }
      },
    });

    vm.runInContext(`
      ${TOKEN_SRC}
      async function pollPsForProjectCore(id, token) {
        if (!isBackgroundPollingSuspended()) {
          consumePendingWakeCatchUp(id, 'ps', token, getBackgroundPollingWakeEpoch());
        }
        onCoreRun(token);
      }
      globalThis.tk = {
        activateWatcherCoordinator,
        runBackgroundWatcherOperation,
        startPsPolling,
        pollPsForProject,
        installPowerMonitorBackgroundPollingListeners,
        pendingWakeCatchUps,
      };
    `, ctx);

    ctx.tk.installPowerMonitorBackgroundPollingListeners(powerMonitor);
    ctx.tk.activateWatcherCoordinator(P);
    ctx.tk.startPsPolling(P, NEW_TOKEN);

    const holdGate = createGate();
    const heldTicket = ctx.tk.runBackgroundWatcherOperation(P, 'chokidar-change', async () => {
      await holdGate.promise;
    }, { operationKey: 'chokidar-change:/tmp/b.psd' });

    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settleMicrotasks();
    const newerObligation = ctx.tk.pendingWakeCatchUps.get(P)?.ps;
    assert.ok(newerObligation && newerObligation.activationToken === NEW_TOKEN, 'wake obligation belongs to NEW_TOKEN');

    // Enqueue a stale-token pollPsForProject directly behind the held ticket, then release the ticket.
    // The stale-token poll actually throws in pollPsForProject catch, which must NOT clear NEW_TOKEN's obligation.
    const staleAttempt = ctx.tk.pollPsForProject(P, OLD_TOKEN);
    holdGate.release();
    await heldTicket;
    await clock.advance(10);
    await staleAttempt;
    await settleMicrotasks();

    assert.equal(staleThrew, true, 'stale-token poll actually threw inside pollPsForProject');
    assert.deepEqual(coreTokens, [OLD_TOKEN, NEW_TOKEN], 'NEW_TOKEN wake catch-up ran cleanly after stale-token throw');
    assert.equal(ctx.tk.pendingWakeCatchUps.has(P), false, 'NEW_TOKEN obligation consumed by its own catch-up');
  }
});
