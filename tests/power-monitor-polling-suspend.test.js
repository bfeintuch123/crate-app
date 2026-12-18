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

  // While suspended, explicit direct poll calls (e.g. pre-package drain or explicit scan) still run
  // and production poll/package functions are never gated by isBackgroundPollingSuspended().
  h.powerMonitor.emit('suspend');
  assert.equal(h.clock.count(), 0);
  const pollLsofSrc = fn('pollLsofForProject');
  const pollPsSrc = fn('pollPsForProject');
  const pollLastUsedSrc = fn('pollLastUsedForProject');
  assert.equal(pollLsofSrc.includes('isBackgroundPollingSuspended'), false);
  assert.equal(pollPsSrc.includes('isBackgroundPollingSuspended'), false);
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

function createProductionCoordinatorHarness(projectId = 'proj-coord', activationToken = 101) {
  const clock = createManualClock();
  const powerMonitor = new EventEmitter();
  const account = { allowed: true, generation: 1, identity: 'account-a' };
  const accountSession = {
    get generation() { return account.generation; },
    canUseWorkspace: () => account.allowed,
    snapshot: () => ({ identity: account.identity ? { id: account.identity } : null }),
  };

  const watchStartedAt = clock.now() - 10_000;
  const projects = [{ id: projectId, status: 'watching', watchStartedAt, files: [], pendingFiles: [] }];
  const staged = [];
  const calls = {
    psCore: [],
    mdfind: [],
    getRunningPids: [],
    lsofShell: [],
  };

  let pidResponder = (cb) => cb([], new Map());
  let psCoreResponder = async () => {};
  let mdfindResponder = async () => ({ stdout: Buffer.from('') });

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
    canUseNativeProcessWatcher: () => false,
    canUseHardenedProcessFallback: () => false,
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
