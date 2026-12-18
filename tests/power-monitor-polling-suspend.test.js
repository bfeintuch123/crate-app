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
        await Promise.resolve();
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
