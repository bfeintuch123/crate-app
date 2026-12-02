'use strict';

// PR-7 "Shared Figma request scheduler": one scheduler with per-tier token
// buckets starts every recurring Figma poll.  These cases drive the
// scheduler factory with a fake clock, timers and random source.
//
// Reuses the real IPC/store/observer harness read-only (as the Olivia suite
// does) only to reach main.js's factory through its test hooks; nothing is
// added to production code.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const assert = require('./bounded-assert');
const harnessPath = path.join(__dirname, 'provenance-dual-write.test.js');
let harness = fs.readFileSync(harnessPath, 'utf8');
function replaceExactlyOnce(before, after) {
  assert.equal(harness.split(before).length - 1, 1, `harness anchor drift: ${before}`);
  harness = harness.replace(before, after);
}
replaceExactlyOnce("const test = require('node:test');",
  "const schedulerTest = require('node:test'); const test = new Proxy(schedulerTest, { apply() {} });");
replaceExactlyOnce('  captureProjectOperation,\n  runScanOnOpen',
  '  createFigmaRequestScheduler, isFigmaPollResultActive, FIGMA_TIER_RATES_PER_MINUTE,\n' +
  '  getFigmaRequestSchedulerForTest() { return figmaRequestScheduler; },\n' +
  "  runFigmaPollWithTrigger(projectId, activationToken, trigger) { return pollFigmaForProjectCore(projectId, trigger === 'initial', activationToken, null, { trigger }); },\n" +
  '  captureProjectOperation,\n  runScanOnOpen');
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + schedulerCases.toString() + ')();\n', harnessPath);

function schedulerCases() {
  const { createFigmaRequestScheduler, FIGMA_TIER_RATES_PER_MINUTE } = metadataTestHooks;
  const MINUTE = 60_000;

  // A fake clock and timer queue.  `random` yields the given draws in turn.
  function createHarness({ draws = [0.5], seat = null, retryAt = () => 0, cost = () => ({ tier: 3, count: 1 }), poll } = {}) {
    let clock = 1_000_000;
    let drawIndex = 0;
    const timers = new Map();
    let nextTimerId = 1;
    const polls = [];
    const state = { seat };
    const scheduler = createFigmaRequestScheduler({
      now: () => clock,
      setTimer: (fn, delayMs) => {
        const id = nextTimerId++;
        timers.set(id, { fn, dueAt: clock + delayMs, delayMs });
        return id;
      },
      clearTimer: (id) => { timers.delete(id); },
      random: () => draws[drawIndex++ % draws.length],
      runPoll: async (projectId, activationToken) => {
        polls.push({ projectId, activationToken, at: clock });
        return poll ? poll(projectId, scheduler, clock) : { addedCount: 0 };
      },
      getSeat: () => state.seat,
      getRetryAt: retryAt,
      getVersionCost: cost,
    });
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };
    // Advances the clock, firing due timers in order.
    const advance = async (ms) => {
      const target = clock + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.dueAt <= target)
          .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock = Math.max(clock, due[1].dueAt);
        due[1].fn();
        await settle();
      }
      clock = target;
    };
    return {
      scheduler, timers, polls, state, advance, settle,
      get now() { return clock; },
    };
  }

  schedulerTest('PR-7: one timer serves every project; jitter stays within ±10 % of the interval', async () => {
    for (const [draw, expected] of [[0, 54_000], [0.5, 60_000], [0.999999, 66_000]]) {
      const h = createHarness({ draws: [draw] });
      h.scheduler.register('p1', 'token-1');
      assert.equal(h.timers.size, 1);
      assert.equal([...h.timers.values()][0].delayMs, expected);
    }
    const h = createHarness({ draws: Array.from({ length: 200 }, (_, index) => ((index * 37) % 100) / 100) });
    for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
    assert.equal(h.timers.size, 1, 'seven projects, one armed timer');
    for (let index = 0; index < 7; index++) {
      const due = h.scheduler.entry(`p${index}`).nextDueAt - h.now;
      assert.ok(due >= 54_000 && due <= 66_000, `due in ${due} ms`);
    }
  });

  schedulerTest('PR-7: idle polls back off 60 s → 120 → 240 → 300 s (cap), and any activity resets to 60 s', async () => {
    let active = false;
    const h = createHarness({ poll: () => (active ? { addedCount: 1 } : { addedCount: 0 }) });
    h.scheduler.register('p1', 1);
    const intervals = [];
    for (let round = 0; round < 5; round++) {
      await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
      intervals.push(h.scheduler.entry('p1').intervalMs);
    }
    assert.deepEqual(intervals, [120_000, 240_000, 300_000, 300_000, 300_000]);
    active = true;
    await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
    assert.equal(h.scheduler.entry('p1').intervalMs, 60_000);
    // A read counts as activity too.
    assert.equal(metadataTestHooks.isFigmaPollResultActive({ candidateDiagnostics: { readDecisionCounts: { read: 1 } } }), true);
    assert.equal(metadataTestHooks.isFigmaPollResultActive({ commitPending: true }), true);
    assert.equal(metadataTestHooks.isFigmaPollResultActive({ skipped: true, reason: 'in-progress' }), false);
  });

  schedulerTest('PR-7: buckets hold across 7 projects (every project polls; reads stay within the budget)', async () => {
    // Each poll makes its /meta check (tier 3) and wants a read: tier 1 and
    // tier 2, as the decider takes them for a timer read.
    let reads = 0;
    let deferredReads = 0;
    const h = createHarness({
      seat: 'high',
      draws: Array.from({ length: 97 }, (_, index) => (index * 13 % 97) / 97),
      poll: (projectId, scheduler) => {
        scheduler.charge(3, 1);
        if (scheduler.tryTake([1, 2])) reads += 1;
        else deferredReads += 1;
        return { addedCount: 1 };
      },
    });
    for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
    const minutes = 20;
    await h.advance(minutes * MINUTE);
    const rates = FIGMA_TIER_RATES_PER_MINUTE.high;
    const polled = new Set(h.polls.map(entry => entry.projectId));
    assert.equal(polled.size, 7, 'every project is polled');
    assert.ok(reads <= rates[1] + rates[1] * minutes, `tier 1 reads ${reads}`);
    assert.ok(reads + deferredReads === h.polls.length);
    assert.ok(h.polls.length <= rates[3] + rates[3] * minutes, `tier 3 checks ${h.polls.length}`);
    // With 7 projects each polling about once a minute, the tier 1 budget
    // (10/min) is not exceeded and few reads wait.
    assert.ok(reads >= h.polls.length * 0.9, `reads ${reads} of ${h.polls.length}`);
  });

  schedulerTest('PR-7: buckets hold across 7 projects when they want more reads than the seat allows', async () => {
    for (const seat of ['low', null]) {
      let reads = 0;
      let wanted = 0;
      const h = createHarness({
        seat,
        draws: Array.from({ length: 97 }, (_, index) => (index * 13 % 97) / 97),
        poll: (projectId, scheduler) => {
          scheduler.charge(3, 1);
          wanted += 1;
          if (scheduler.tryTake([1, 2])) reads += 1;
          return { addedCount: 1 };
        },
      });
      for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
      const minutes = 20;
      await h.advance(minutes * MINUTE);
      const perMinute = FIGMA_TIER_RATES_PER_MINUTE[seat || 'unknown'][1];
      assert.ok(wanted > perMinute * (minutes + 1), `the projects want more reads (${wanted}) than the budget`);
      assert.ok(reads <= perMinute * (minutes + 1), `${seat || 'unknown'} seat: ${reads} reads within ${perMinute * (minutes + 1)}`);
      assert.ok(reads >= perMinute * minutes * 0.8, `the budget is used, not starved (${reads})`);
    }
  });

  schedulerTest('PR-7: an idle bucket refills only to one minute\'s worth (no burst after a quiet hour)', async () => {
    const h = createHarness({ seat: 'high' });
    h.scheduler.charge(1, 10);
    assert.equal(h.scheduler.available(1), 0);
    await h.advance(60 * MINUTE);
    assert.equal(h.scheduler.available(1), FIGMA_TIER_RATES_PER_MINUTE.high[1]);
    await h.advance(30_000);
    assert.equal(h.scheduler.available(1), FIGMA_TIER_RATES_PER_MINUTE.high[1]);
  });

  schedulerTest('PR-7: tier 3 admission: with more projects than the /meta budget, polls wait for tokens instead of bursting', async () => {
    const h = createHarness({ seat: 'low', cost: () => ({ tier: 3, count: 1 }), poll: (projectId, scheduler) => { scheduler.charge(3, 1); return { addedCount: 1 }; } });
    const lowRates = FIGMA_TIER_RATES_PER_MINUTE.low;
    for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
    // A large /meta debt (as many Scan Nows could leave): no timer poll
    // starts until the bucket is back above zero (about 9 minutes at 10 a
    // minute), so the debt is never made worse by timers.
    h.scheduler.charge(3, lowRates[3] * 10);
    await h.advance(8 * MINUTE);
    assert.equal(h.polls.length, 0, 'timer polls wait while the /meta budget is in debt');
    await h.advance(4 * MINUTE);
    assert.ok(h.polls.length > 0, 'they resume once it is repaid');
    assert.ok(h.polls.length <= lowRates[3] * 3, `polls ${h.polls.length}`);
    assert.ok(h.scheduler.available(3) > -lowRates[3], 'debt is paid back by waiting, not by more requests');
    assert.equal(h.scheduler.available(1) <= lowRates[1], true);
  });

  schedulerTest('PR-7: seat-aware rates: low < unknown < high, and the seat can change at run time', () => {
    const h = createHarness({ seat: 'low' });
    assert.equal(h.scheduler.available(1), FIGMA_TIER_RATES_PER_MINUTE.low[1]);
    assert.equal(h.scheduler.available(3), FIGMA_TIER_RATES_PER_MINUTE.low[3]);
    const unknown = createHarness({ seat: null });
    assert.equal(unknown.scheduler.available(3), FIGMA_TIER_RATES_PER_MINUTE.unknown[3]);
    const high = createHarness({ seat: 'high' });
    assert.equal(high.scheduler.available(2), FIGMA_TIER_RATES_PER_MINUTE.high[2]);
    for (const tier of [1, 2, 3]) {
      assert.ok(FIGMA_TIER_RATES_PER_MINUTE.low[tier] < FIGMA_TIER_RATES_PER_MINUTE.unknown[tier]);
      assert.ok(FIGMA_TIER_RATES_PER_MINUTE.unknown[tier] < FIGMA_TIER_RATES_PER_MINUTE.high[tier]);
    }
    // A low seat learned later caps the bucket at its rate.
    high.state.seat = 'low';
    assert.equal(high.scheduler.available(2), FIGMA_TIER_RATES_PER_MINUTE.low[2]);
  });

  schedulerTest('PR-7: Retry-After is respected: a project in a backoff is not polled before it ends', async () => {
    let retryAt = 0;
    const h = createHarness({ retryAt: () => retryAt });
    h.scheduler.register('p1', 1);
    retryAt = h.now + 10 * MINUTE;
    await h.advance(9 * MINUTE);
    assert.equal(h.polls.length, 0);
    await h.advance(2 * MINUTE);
    assert.equal(h.polls.length, 1);
    assert.ok(h.polls[0].at >= retryAt);
    // A poll that reports a retry time is not woken before it.
    const h2 = createHarness({ poll: (projectId, scheduler, now) => ({ rateLimited: true, retryAt: now + 7 * MINUTE }) });
    h2.scheduler.register('p1', 1);
    await h2.advance(MINUTE + 10_000);
    assert.equal(h2.polls.length, 1);
    assert.ok(h2.scheduler.entry('p1').nextDueAt >= h2.polls[0].at + 7 * MINUTE);
  });

  schedulerTest('PR-7: unregister, clear and stop leave no timer; a stopped scheduler takes nothing new', async () => {
    const h = createHarness();
    h.scheduler.register('p1', 1);
    h.scheduler.register('p2', 2);
    assert.equal(h.timers.size, 1);
    h.scheduler.unregister('p1');
    assert.equal(h.timers.size, 1);
    h.scheduler.unregister('p2');
    assert.equal(h.timers.size, 0, 'no project, no timer');
    h.scheduler.register('p3', 3);
    h.scheduler.clear();
    assert.equal(h.timers.size, 0);
    h.scheduler.register('p4', 4);
    h.scheduler.stop();
    assert.equal(h.timers.size, 0);
    assert.equal(h.scheduler.register('p5', 5), false);
    assert.equal(h.timers.size, 0);
    // A poll that ends after its project was unregistered re-arms nothing.
    let release;
    const h2 = createHarness({ poll: () => new Promise(resolve => { release = () => resolve({ addedCount: 0 }); }) });
    h2.scheduler.register('p1', 1);
    await h2.advance(MINUTE + 10_000);
    assert.equal(h2.polls.length, 1);
    h2.scheduler.unregister('p1');
    release();
    await h2.settle();
    assert.equal(h2.timers.size, 0);
  });

  schedulerTest('PR-7: a poll firing early (the timer called by hand) replaces the armed timer, never doubles it', async () => {
    const h = createHarness();
    h.scheduler.register('p1', 1);
    assert.equal(h.timers.size, 1);
    h.scheduler.fire();
    await h.settle();
    assert.equal(h.polls.length, 1, 'the earliest project runs');
    assert.equal(h.timers.size, 1, 'exactly one timer stays armed');
  });

  // The read stage: a timer read takes tier 1 and tier 2 tokens or waits;
  // Scan Now, a link change and the first scan are charged but never wait.
  async function withDecidingFigmaParser(work) {
    const previousFigmaStub = STUBS.get('./parsers/figma');
    const { FigmaParser } = require('../parsers/figma');
    const decisions = [];
    let changeVersion = '1';
    class DecidingFigmaParser extends FigmaParser {
      async getStoredToken() { return 'synthetic-figma-token'; }
      async autoTrackScan(options = {}) {
        const fileKey = options.fileKeys[0];
        const changeToken = { source: 'meta', version: changeVersion, touchedAt: `2026-12-02T10:00:0${changeVersion}Z` };
        const decision = options.decideFileRead({
          fileKey, primaryKey: fileKey, scopeEntry: options.scopeEntries[0], changeToken, allChangeTokens: { [fileKey]: changeToken },
        });
        decisions.push(decision);
        const scan = makeSyntheticFigmaScan(fileKey, []);
        if (decision && decision.scopeEntry) {
          scan.scopeEntries = [{ ...decision.scopeEntry, fileKey, primaryKey: fileKey, readDecision: decision.reason }];
        } else {
          scan.scopeEntries = [{ ...scan.scopeEntries[0], readDecision: 'read', changeToken }];
        }
        return scan;
      }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: DecidingFigmaParser }));
    try {
      return await work({ decisions, setVersion: (version) => { changeVersion = version; } });
    } finally {
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
    }
  }

  schedulerTest('PR-7: a timer read waits for the shared budget; Scan Now, a link change and the first scan never wait', { timeout: 20000 }, async () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    const realNow = Date.now;
    try {
      await withDecidingFigmaParser(async ({ decisions, setVersion }) => {
        const synthetic = await createSyntheticFigmaScanProject('PR-7 budget');
        const { projectId, activationToken } = synthetic;
        // Never read, budget empty: a timer read waits ("not scanned"); a
        // manual read and a first scan go ahead, charged as debt.
        scheduler.resetBudget();
        scheduler.charge(1, 50);
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.equal(decisions.at(-1).reason, 'request-budget');
        assert.equal(decisions.at(-1).scopeEntry.fileFetchStatus, 'not-attempted');
        for (const trigger of ['initial', 'manual', 'link-change']) {
          const before = scheduler.available(1);
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, trigger);
          assert.equal(decisions.at(-1), null, `${trigger} reads`);
          assert.ok(scheduler.available(1) < before, `${trigger} is charged`);
        }
        // Read once (the manual poll above); ten minutes later Figma reports a
        // change and the budget is empty: the timer read waits, shown as a
        // changed file read again soon.
        Date.now = () => realNow() + 10 * 60_000;
        scheduler.resetBudget();
        scheduler.charge(1, 50);
        setVersion('2');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        const deferred = decisions.at(-1);
        assert.equal(deferred.reason, 'request-budget');
        assert.equal(deferred.scopeEntry.readDeferredReason, 'paced');
        assert.match(deferred.scopeEntry.warning, /^Figma file changed\. Crate reads it again within \d+ min\.$/);
        // With budget back, the timer reads.
        scheduler.resetBudget();
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.equal(decisions.at(-1), null);
      });
    } finally {
      Date.now = realNow;
      scheduler.resetBudget();
    }
  });

  schedulerTest('PR-7: the app\'s scheduler is registered by Figma polling and leaves nothing behind', () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    assert.equal(typeof scheduler.register, 'function');
    assert.equal(scheduler.size, 0);
    assert.equal(scheduler.timerArmed, false);
  });
}
