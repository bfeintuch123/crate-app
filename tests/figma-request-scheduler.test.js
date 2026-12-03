'use strict';

// PR-7 "Shared Figma request scheduler": one scheduler with per-tier token
// buckets starts every recurring Figma poll, and Crate paces Figma requests
// by Figma's published rate limits (per tier, seat and plan of the file;
// monthly tier 1 caps; server cooldowns kept for the same Figma identity).
//
// The factory cases drive the scheduler with a fake clock, timers and random
// source.  The wiring cases run the app's own scheduler and policy through
// the real parser with a mocked Figma API.  Reuses the real IPC/store harness
// read-only (as the Olivia suite does) to reach main.js through test hooks;
// nothing is added to production code.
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
// PR-7 fix round 3 (D5): the harness's Electron gains a reversible
// stand-in for safeStorage, so the records' key can be created and read.
replaceExactlyOnce("setStub('electron', () => ({\n  app: {",
  "setStub('electron', () => ({\n  safeStorage: globalThis.__crateFakeSafeStorage,\n  app: {");
globalThis.__crateFakeSafeStorage = {
  available: true,
  isEncryptionAvailable() { return this.available; },
  encryptString: (text) => Buffer.from(`fake-safe:${text}`, 'utf8'),
  decryptString(buffer) {
    const text = Buffer.from(buffer).toString('utf8');
    if (!text.startsWith('fake-safe:')) throw new Error('undecryptable');
    return text.slice('fake-safe:'.length);
  },
};
replaceExactlyOnce('  captureProjectOperation,\n  runScanOnOpen',
  '  createFigmaRequestScheduler, isFigmaPollResultActive, FIGMA_RATE_LIMITS, getFigmaRatesPerMinute,\n' +
  '  getFigmaRateLimitPolicy, setFigmaRateLimitPolicy, handleFigmaApiRequest, adoptFigmaIdentity,\n' +
  '  getFigmaMonthlyTier1Left, getFigmaTier1Mode, getFigmaPollVersionCost, getFigmaRateLimitRetryAt,\n' +
  '  getFigmaQuotaKeyer, configureFigmaQuotaSecretStore, readFigmaQuotaRecords, getFigmaFileSeat, getFigmaFilePlan,\n' +
  '  hasFigmaIdentityReadFile, getFigmaMonthlyTier1Used,\n' +
  '  simulateFigmaRestartForTest() { figmaRateLimitBackoffs.clear(); figmaQuotaKeyerCache = null; figmaRequestScheduler.resetBudget(); },\n' +
  '  resetFigmaIdentityLearningForTest() { figmaIdentityLearnFailedAt = 0; },\n' +
  '  purgeAllFigmaScanStateForTest() { purgeAllFigmaScanState(); },\n' +
  '  getFigmaPackageTransferBlockForTest(projectId) { return figmaPackageTransferBlocks.get(projectId) || null; },\n' +
  '  markFigmaFilesReadByIdentity, getFigmaPlanCooldownUntil, getFigmaSeat, formatFigmaWaitEnd,\n' +
  '  beginFigmaUserInitiatedRead, updateFigmaRequestState, clearFigmaRequestState,\n' +
  // Round 9: the connect checks, one link check, the dispatch gate, and the
  // number of callers sharing link validations (read only).
  '  startFigmaConnectPreflights, preflightTrackedFigmaLocator, createFigmaBackgroundDispatchGate,\n' +
  '  figmaLinkValidationRefsForTest() { return [...figmaLinkValidationInFlight.values()].reduce((sum, entry) => sum + entry.refs, 0); },\n' +
  '  figmaUserReadsInFlightForTest() { return figmaUserInitiatedReads; },\n' +
  '  astraR11Readers(projectId) { return Math.max(0, ...[...figmaReadRegistry.values()].filter(entry => entry.projectId === projectId).map(entry => entry.owners.size)); },\n' +
  '  getFigmaRequestSchedulerForTest() { return figmaRequestScheduler; },\n' +
  '  ensureFigmaQuotaIdentity,\n' +
  '  hasJoinedPackageFigmaReadForSolR11(projectId) { return [...figmaReadRegistry.values()].some(entry => entry.projectId === projectId && entry.owners.size > 1 && [...entry.owners].some(owner => owner.kind === \'pre-package\')); },\n' +
  // Fix round 6: a watch start as after an app restart (the same call the
  // startup recovery makes), with the in-memory Figma state gone.
  '  async simulateWatchRestartForTest(projectId) { stopWatching(projectId); figmaRateLimitBackoffs.clear(); figmaQuotaKeyerCache = null; figmaRequestScheduler.resetBudget(); return startWatching(projectId, { preserveWatchStartedAt: true }); },\n' +
  "  runFigmaPollWithTrigger(projectId, activationToken, trigger) { return pollFigmaForProjectCore(projectId, trigger === 'initial', activationToken, null, { trigger }); },\n" +
  '  captureProjectOperation,\n  runScanOnOpen');
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + schedulerCases.toString() + ')();\n', harnessPath);

function schedulerCases() {
  const { createFigmaRequestScheduler, FIGMA_RATE_LIMITS, getFigmaRatesPerMinute } = metadataTestHooks;
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;

  // A fake clock and timer queue.  `random` yields the given draws in turn.
  function createHarness({
    draws = [0.5], seat = null, retryAt = () => 0, cost = () => ({ tier: 3, count: 1, plan: null }),
    poll, userReadPending = () => false,
  } = {}) {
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
      isUserReadPending: userReadPending,
    });
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    };
    let fires = 0;
    // Advances the clock, firing due timers in order.
    const advance = async (ms) => {
      const target = clock + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.dueAt <= target)
          .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock = Math.max(clock, due[1].dueAt);
        fires += 1;
        due[1].fn();
        await settle();
      }
      clock = target;
    };
    return {
      scheduler, timers, polls, state, advance, settle,
      get now() { return clock; },
      get fires() { return fires; },
    };
  }

  // ---------- the factory ----------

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
    const { isFigmaPollResultActive } = metadataTestHooks;
    assert.equal(isFigmaPollResultActive({ candidateDiagnostics: { readDecisionCounts: { read: 1 } } }), true);
    assert.equal(isFigmaPollResultActive({ commitPending: true }), true);
    assert.equal(isFigmaPollResultActive({ error: 'poll-failed' }), true, 'an error is activity (Fable R6)');
    assert.equal(isFigmaPollResultActive({ errors: ['Figma file request failed.'] }), true, 'an errors list is activity (Neon L1)');
    for (const waiting of ['paced', 'retry-paced', 'request-budget']) {
      assert.equal(isFigmaPollResultActive({ candidateDiagnostics: { readDecisionCounts: { [waiting]: 1 } } }), true,
        `a file waiting on ${waiting} is not idle (M1)`);
    }
    assert.equal(isFigmaPollResultActive({ skipped: true, reason: 'in-progress' }), false);
  });

  schedulerTest('M1: a file waiting on pacing or the budget is looked at again when its wait ends', async () => {
    let wait = null;
    const h = createHarness({ poll: (projectId, scheduler, now) => (wait ? { addedCount: 0, waitUntil: now + wait } : { addedCount: 0 }) });
    h.scheduler.register('p1', 1);
    // Idle until the interval is 300 s.
    for (let round = 0; round < 3; round++) await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
    assert.equal(h.scheduler.entry('p1').intervalMs, 300_000);
    // Now a change waits 20 s (PR-2 pacing or the budget).
    wait = 20_000;
    await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
    const due = h.scheduler.entry('p1').nextDueAt - h.now;
    assert.ok(due >= 20_000 && due <= 21_100, `next look in ${due} ms, at the end of the 20 s wait`);
    assert.equal(h.scheduler.entry('p1').intervalMs, 60_000, 'a waiting file is not idle');
  });

  schedulerTest('PR-7: buckets hold across 7 projects when they want more reads than the seat and plan allow', async () => {
    // Seven projects polling about once a minute want ~7 reads a minute:
    // more than a low seat (1) or the fallback (6) allows.
    for (const [seat, plan] of [['low', null], [null, null]]) {
      let reads = 0;
      let wanted = 0;
      const h = createHarness({
        seat,
        cost: () => ({ tier: 3, count: 1, plan }),
        draws: Array.from({ length: 97 }, (_, index) => (index * 13 % 97) / 97),
        poll: (projectId, scheduler) => {
          // As the request observer charges what each poll really spent.
          scheduler.charge(3, 1, plan);
          wanted += 1;
          if (scheduler.reserve(projectId, [1, 2], plan)) {
            reads += 1;
            scheduler.charge(1, 1, plan);
            scheduler.charge(2, 1, plan);
          }
          return { addedCount: 1 };
        },
      });
      for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
      const minutes = 20;
      await h.advance(minutes * MINUTE);
      const perMinute = getFigmaRatesPerMinute(seat, plan)[1];
      assert.ok(wanted > perMinute * (minutes + 1), `${seat}/${plan}: the projects want more reads (${wanted}) than the budget`);
      assert.ok(reads <= perMinute * (minutes + 1), `${seat}/${plan}: ${reads} reads within ${perMinute * (minutes + 1)}`);
      assert.ok(reads >= perMinute * minutes * 0.8, `${seat}/${plan}: the budget is used, not starved (${reads})`);
    }
  });

  schedulerTest('B2: 7 projects due at once with 1 token: exactly one is admitted, in the same turn as the check', async () => {
    const h = createHarness({ seat: 'low', draws: [0.5], poll: () => new Promise(() => {}) });
    for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
    // Leave exactly one tier 3 token.
    h.scheduler.charge(3, FIGMA_RATE_LIMITS.perMinute.viewCollab[3] - 1);
    assert.ok(Math.abs(h.scheduler.available(3) - 1) < 0.01);
    h.scheduler.fire();
    await h.settle();
    assert.equal(h.polls.length, 1, 'one token, one poll');
    assert.ok(h.scheduler.available(3) < 0.01, 'its token is reserved at admission');
    assert.equal(h.scheduler.entry(h.polls[0].projectId).reserved.length, 1);
  });

  schedulerTest('B2: a poll\'s reservation is refunded when it ends; what it really spent stays charged', async () => {
    const h = createHarness({
      seat: 'high', cost: () => ({ tier: 3, count: 1, plan: 'pro' }),
      poll: (projectId, scheduler) => { scheduler.charge(3, 1, 'pro'); return { addedCount: 0 }; },
    });
    h.scheduler.register('p1', 1);
    const before = h.scheduler.available(3, 'pro');
    await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
    assert.ok(Math.abs(before - h.scheduler.available(3, 'pro') - 1) < 0.1, 'one /meta request is one token');
    assert.deepEqual(h.scheduler.entry('p1').reserved, []);
  });

  schedulerTest('Neon M4: a timer poll\'s version check leaves the user-read reserve, unless the bucket is too small for both', async () => {
    const h = createHarness({ cost: () => ({ costs: [{ tier: 2, count: 1 }], plan: null }) });
    h.scheduler.register('p1', 1);
    const reserve = FIGMA_RATE_LIMITS.backgroundReserve;
    h.scheduler.charge(2, getFigmaRatesPerMinute(null, null)[2] - reserve[2]);
    h.scheduler.fire();
    await h.settle();
    assert.equal(h.polls.length, 0, 'only the reserve is left: the timer poll waits');
    const tiny = createHarness({ seat: 'low', cost: () => ({ costs: [{ tier: 1, count: 5 }], plan: null }) });
    tiny.scheduler.register('p1', 1);
    tiny.scheduler.fire();
    await tiny.settle();
    assert.equal(tiny.polls.length, 1, 'a one-token bucket still admits a poll (Fable L1)');
  });

  schedulerTest('PR-7: an idle bucket refills only to one minute\'s worth (no burst after a quiet hour)', async () => {
    const h = createHarness({ seat: 'high' });
    const perMinute = getFigmaRatesPerMinute('high', 'pro')[1];
    h.scheduler.charge(1, perMinute, 'pro');
    assert.equal(h.scheduler.available(1, 'pro'), 0);
    await h.advance(60 * MINUTE);
    assert.equal(h.scheduler.available(1, 'pro'), perMinute);
  });

  schedulerTest('PR-7: a /meta debt keeps timer polls waiting until it is repaid; a version cost above a bucket still runs (Fable L1)', async () => {
    const h = createHarness({ seat: 'low', poll: (projectId, scheduler) => { scheduler.charge(3, 1); return { addedCount: 1 }; } });
    const lowRates = FIGMA_RATE_LIMITS.perMinute.viewCollab;
    for (let index = 0; index < 7; index++) h.scheduler.register(`p${index}`, index);
    h.scheduler.charge(3, lowRates[3] * 10);
    await h.advance(8 * MINUTE);
    assert.equal(h.polls.length, 0, 'timer polls wait while the /meta budget is in debt');
    await h.advance(4 * MINUTE);
    assert.ok(h.polls.length > 0, 'they resume once it is repaid');
    const big = createHarness({ seat: 'low', cost: () => ({ tier: 3, count: 50, plan: null }) });
    big.scheduler.register('many-links', 1);
    await big.advance(2 * MINUTE);
    assert.ok(big.polls.length >= 1, 'a cost above the bucket capacity is capped, not starved');
  });

  schedulerTest('B1: a Retry-After beyond 24.8 days is slept in chunks of at most a day, never as a 1 ms loop', async () => {
    let retryAt = 0;
    const h = createHarness({ retryAt: () => retryAt });
    h.scheduler.register('p1', 1);
    retryAt = h.now + 30 * DAY;
    await h.advance(MINUTE + 10_000);
    assert.equal(h.polls.length, 0);
    for (const timer of h.timers.values()) assert.ok(timer.delayMs <= DAY, `armed for ${timer.delayMs} ms`);
    const firesBefore = h.fires;
    await h.advance(29 * DAY);
    assert.equal(h.polls.length, 0, 'no poll before the server cooldown ends');
    assert.ok(h.fires - firesBefore <= 31, `${h.fires - firesBefore} wake-ups in 29 days`);
    await h.advance(2 * DAY);
    assert.ok(h.polls.length >= 1, 'polling resumes once the cooldown ended');
    assert.ok(h.polls[0].at >= retryAt, 'and not before');
    // Neon's variant: the wait comes from a poll result's retryAt while the
    // app's getRetryAt says 0.  A chunk wake-up never runs it early.
    const h2 = createHarness({ poll: (projectId, scheduler, now) => ({ rateLimited: true, retryAt: now + 30 * DAY }) });
    h2.scheduler.register('p1', 1);
    await h2.advance(MINUTE + 10_000);
    assert.equal(h2.polls.length, 1);
    await h2.advance(29 * DAY);
    assert.equal(h2.polls.length, 1, 'the 30-day wait is not bypassed');
    await h2.advance(2 * DAY);
    assert.ok(h2.polls.length >= 2);
    assert.ok(h2.polls[1].at >= h2.polls[0].at + 30 * DAY);
  });

  schedulerTest('B1 with real timers: a 30-day wait arms one timer and raises no TimeoutOverflowWarning', async () => {
    const warnings = [];
    const onWarning = (warning) => { if (warning && warning.name === 'TimeoutOverflowWarning') warnings.push(warning); };
    process.on('warning', onWarning);
    let fires = 0;
    const scheduler = createFigmaRequestScheduler({
      setTimer: (fn, delayMs) => setTimeout(() => { fires += 1; fn(); }, delayMs),
      clearTimer: (timer) => clearTimeout(timer),
      getRetryAt: () => Date.now() + 30 * DAY,
      runPoll: async () => ({ addedCount: 0 }),
    });
    try {
      scheduler.register('p1', 1);
      scheduler.fire();
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(fires, 0, 'no 1 ms wake-ups');
      assert.deepEqual(warnings, []);
      assert.equal(scheduler.timerArmed, true);
    } finally {
      scheduler.stop();
      process.removeListener('warning', onWarning);
    }
  });

  schedulerTest('B3/P4: a connection change brings every waiting project back to the base interval, not before a kept cooldown', async () => {
    let cooldownUntil = 0;
    const h = createHarness({ poll: () => ({ addedCount: 0 }) });
    h.scheduler.register('p1', 1);
    h.scheduler.register('p2', 2);
    // Backed off and behind an old 10-day Retry-After.
    for (let round = 0; round < 4; round++) await h.advance(5 * MINUTE + 10_000);
    const stranded = h.now + 10 * DAY;
    assert.ok(h.scheduler.entry('p1').intervalMs > 60_000, 'backed off before the reconnect');
    h.scheduler.onConnectionChange({ dueAtFor: () => stranded });
    for (const id of ['p1', 'p2']) {
      assert.equal(h.scheduler.entry(id).intervalMs, 60_000);
      assert.ok(h.scheduler.entry(id).nextDueAt >= stranded, 'the same identity keeps the server cooldown');
    }
    // Another identity: no cooldown, due at the base interval.  A connect
    // resets no budget (C9; Fable Z12): buckets belong to their identity.
    h.scheduler.charge(3, 2);
    const before = h.scheduler.available(3);
    h.scheduler.onConnectionChange({ dueAtFor: () => cooldownUntil });
    for (const id of ['p1', 'p2']) {
      const due = h.scheduler.entry(id).nextDueAt - h.now;
      assert.ok(due >= 54_000 && due <= 66_000, `due in ${due} ms`);
    }
    assert.ok(Math.abs(h.scheduler.available(3) - before) < 0.01, 'no budget is reset by a connection change');
    assert.equal(h.timers.size, 1, 're-armed');
    await h.advance(70_000);
    assert.ok(h.polls.length >= 2, 'both poll again at the base interval');
  });

  schedulerTest('P3: timer work yields to a user-initiated read and leaves a reserve; clear() keeps the budget (P4)', async () => {
    let pending = true;
    const h = createHarness({ userReadPending: () => pending });
    h.scheduler.register('p1', 1);
    await h.advance(MINUTE + 10_000);
    assert.equal(h.polls.length, 0, 'a user read is in flight');
    pending = false;
    await h.advance(3000);
    assert.equal(h.polls.length, 1);
    // The reserve: with only the reserved tokens left, a timer read waits.
    const reserve = FIGMA_RATE_LIMITS.backgroundReserve;
    const tier1 = getFigmaRatesPerMinute('high', 'pro')[1];
    h.state.seat = 'high';
    h.scheduler.charge(1, tier1 - reserve[1], 'pro');
    assert.equal(h.scheduler.reserve('p1', [1, 2], 'pro', { headroom: reserve }), false);
    assert.equal(h.scheduler.reserve(null, [1], 'pro'), true, 'a user read may still use it');
    // clear() no longer resets the budget.
    const before = h.scheduler.available(1, 'pro');
    h.scheduler.clear();
    assert.ok(Math.abs(h.scheduler.available(1, 'pro') - before) < 0.01);
  });

  schedulerTest('PR-7: Retry-After is respected; unregister, clear and stop leave no timer', async () => {
    let retryAt = 0;
    const h = createHarness({ retryAt: () => retryAt });
    h.scheduler.register('p1', 1);
    retryAt = h.now + 10 * MINUTE;
    await h.advance(9 * MINUTE);
    assert.equal(h.polls.length, 0);
    await h.advance(2 * MINUTE);
    assert.equal(h.polls.length, 1);
    const h2 = createHarness();
    h2.scheduler.register('p1', 1);
    h2.scheduler.register('p2', 2);
    h2.scheduler.unregister('p1');
    h2.scheduler.unregister('p2');
    assert.equal(h2.timers.size, 0);
    h2.scheduler.register('p3', 3);
    h2.scheduler.clear();
    assert.equal(h2.timers.size, 0);
    h2.scheduler.register('p4', 4);
    h2.scheduler.stop();
    assert.equal(h2.timers.size, 0);
    assert.equal(h2.scheduler.register('p5', 5), false);
  });

  schedulerTest('PR-7: a poll firing early (the timer called by hand) replaces the armed timer, never doubles it', async () => {
    const h = createHarness();
    h.scheduler.register('p1', 1);
    h.scheduler.fire();
    await h.settle();
    assert.equal(h.polls.length, 1);
    assert.equal(h.timers.size, 1);
  });

  // ---------- Figma's published limits ----------

  schedulerTest('F1/B1: the rate table is the one in Figma\'s page HTML: each Starter cell spans both seat rows', () => {
    const table = FIGMA_RATE_LIMITS.perMinute;
    // The page's rows as saved on 2026-12-02 (pr7/figma-rate-limits-evidence/
    // table-cells.txt).  Columns: Starter (rowspan 2), Professional,
    // Organization, Enterprise.  Tier 1 for View/Collab and for Starter is
    // monthly; its per-minute bucket is a backstop of 1.
    const published = {
      1: { viewCollab: 'monthly', devFull: [10, 15, 20] },
      2: { viewCollab: 5, devFull: [25, 50, 100] },
      3: { viewCollab: 10, devFull: [50, 100, 150] },
    };
    for (const tier of [1, 2, 3]) {
      ['pro', 'org', 'enterprise'].forEach((plan, column) => {
        assert.equal(table.devFull[plan][tier], published[tier].devFull[column], `Dev/Full ${plan} tier ${tier}`);
      });
      const viewCollab = published[tier].viewCollab === 'monthly' ? 1 : published[tier].viewCollab;
      assert.equal(table.viewCollab[tier], viewCollab, `View/Collab tier ${tier}`);
      assert.equal(table.starter[tier], viewCollab, `Starter (both seats) tier ${tier}`);
      assert.ok(table.fallback[tier] <= (tier === 1 ? 10 : viewCollab), `the fallback is at or below the lowest rate for tier ${tier}`);
    }
    assert.deepEqual({ ...table.fallback }, { 1: 6, 2: 5, 3: 10 });
    assert.deepEqual({ ...FIGMA_RATE_LIMITS.monthlyTier1 }, { starter: 6, viewCollab: 20 });
    assert.equal(getFigmaRatesPerMinute('high', 'starter'), table.starter, 'a Starter file has Starter limits with a Full seat');
    assert.equal(getFigmaRatesPerMinute('low', 'starter'), table.starter);
    assert.equal(getFigmaRatesPerMinute('low', 'pro'), table.viewCollab);
    assert.equal(getFigmaRatesPerMinute('high', 'pro'), table.devFull.pro);
    assert.equal(getFigmaRatesPerMinute('high', 'org'), table.devFull.org);
    assert.equal(getFigmaRatesPerMinute('high', 'enterprise'), table.devFull.enterprise);
    assert.equal(getFigmaRatesPerMinute('high', 'student'), table.fallback, 'student is not on the page: unknown');
    assert.equal(getFigmaRatesPerMinute('high', null), table.fallback);
    assert.equal(getFigmaRatesPerMinute(null, 'org'), table.fallback);
  });

  schedulerTest('P1: every endpoint maps to its tier (the render fallback /v1/images is tier 1); a bad escape never throws', () => {
    const { classifyFigmaApiRequest } = require('../parsers/figma');
    const cases = [
      ['https://api.figma.com/v1/files/K/meta', 3],
      ['https://api.figma.com/v1/me', 3],
      ['https://api.figma.com/v1/files/K/images', 2],
      ['https://api.figma.com/v1/files/K', 1],
      ['https://api.figma.com/v1/files/K?depth=1', 1],
      ['https://api.figma.com/v1/files/K?ids=1%3A2', 1],
      ['https://api.figma.com/v1/files/K/nodes?ids=1%3A2', 1],
      ['https://api.figma.com/v1/images/K?ids=1%3A2&format=png', 1],
    ];
    for (const [url, tier] of cases) assert.equal(classifyFigmaApiRequest(url).tier, tier, url);
    assert.equal(classifyFigmaApiRequest('https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x'), null, 'CDN downloads are not API requests');
    assert.equal(classifyFigmaApiRequest('https://api.figma.com/v1/files/%E0%A4%A/meta').tier, 3, 'Neon L2');
  });

  schedulerTest('X15: every Figma API request site in the parser goes through the request observer', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'parsers', 'figma.js'), 'utf8');
    const sites = source.match(/fetchImpl:[^\n]*/g) || [];
    assert.ok(sites.length >= 4, `${sites.length} request sites`);
    for (const site of sites) assert.match(site, /observedFigmaFetch/, site);
    // Only the candidate token's check opts out (Neon B3).
    assert.equal(source.split('{ observe: false }').length - 1, 1);
    const candidate = source.slice(source.indexOf('async verifyTokenCandidate('), source.indexOf('async verifyTokenCandidate(') + 1500);
    assert.match(candidate, /\{ observe: false \}/);
  });

  // ---------- wiring: the app's scheduler and policy ----------

  function apiResponse(status, payload, headers = {}) {
    const { Readable } = require('stream');
    const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
    const bytes = Buffer.from(JSON.stringify(payload));
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: name => (String(name).toLowerCase() === 'content-length' ? String(bytes.length) : (lower[String(name).toLowerCase()] || null)) },
      body: Readable.from([bytes]),
    };
  }

  // The reader runs in this process here (the harness has no fork).
  function inProcessFigmaReaderLauncher() {
    const { startFigmaStreamWorkerProcess } = require('../parsers/figma-stream-worker');
    const parentHandlers = [];
    let workerHandler = null;
    startFigmaStreamWorkerProcess({
      on: (eventName, handler) => { if (eventName === 'message') workerHandler = handler; },
      postMessage: (message) => setImmediate(() => parentHandlers.forEach(handler => handler(message))),
    });
    return {
      postMessage: (message) => setImmediate(() => workerHandler && workerHandler({ data: message })),
      onMessage: (handler) => parentHandlers.push(handler),
      onExit: () => {},
      kill: () => {},
    };
  }

  // Fix round 3: records are keyed by HMACs; tests key files the same way.
  const fileHash = (fileKey) => metadataTestHooks.getFigmaQuotaKeyer().file(fileKey);
  let testIdentity = null;

  // The records as genuine 429s would have left them for the current
  // identity (tests set them directly).  A seat applies to `seatFiles`
  // (default: the files given a plan).
  function learnPolicy({ seat = null, seatFiles = null, plans = {}, cooldowns = {}, files = {}, readFiles = [], firstScans = [] } = {}) {
    const policy = metadataTestHooks.getFigmaRateLimitPolicy();
    const now = Date.now();
    const record = policy.identity ? policy.records.identities[policy.identity] : policy.records.unkeyed;
    for (const [fileKey, plan] of Object.entries(plans)) policy.records.files[fileHash(fileKey)] = { plan, at: now };
    for (const fileKey of seat ? (seatFiles || Object.keys(plans)) : []) {
      record.files[fileHash(fileKey)] = { ...(record.files[fileHash(fileKey)] || { readAt: null }), seat, seatAt: now };
    }
    for (const fileKey of readFiles) {
      record.files[fileHash(fileKey)] = { ...(record.files[fileHash(fileKey)] || { seat: null, seatAt: null }), readAt: now };
    }
    // [projectId, fileKey]: that project's first scan of the file has read.
    for (const [projectId, fileKey] of firstScans) {
      policy.records.firstScans[policy.keyer.projectFile(projectId, fileKey)] = now;
    }
    Object.assign(record.cooldowns, cooldowns);
    for (const [fileKey, count] of Object.entries(files)) record.monthly.files[fileHash(fileKey)] = count;
    metadataTestHooks.setFigmaRateLimitPolicy(policy);
  }

  // The current identity's record, as stored.
  function storedRecord(identity = testIdentity) {
    const records = storeInstance.get('figmaQuotaRecords', null);
    return records && records.identities ? records.identities[identity] || null : null;
  }

  // Each test starts with no records, as a Figma identity of its own.
  function resetPolicyState(scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest()) {
    if (storeInstance.delete) {
      storeInstance.delete('figmaRateLimitPolicy');
      storeInstance.delete('figmaQuotaRecords');
    }
    globalThis.__crateFakeSafeStorage.available = true;
    metadataTestHooks.clearFigmaRequestState();
    metadataTestHooks.resetFigmaIdentityLearningForTest();
    scheduler.resetBudget();
    testIdentity = require('crypto').randomBytes(8).toString('hex');
    metadataTestHooks.adoptFigmaIdentity(testIdentity);
  }

  // A synthetic project read by the real parser against a mocked Figma API.
  // `respond(endpoint, defaults)` may answer a request itself.
  async function withRealParserProject(name, { headers = () => ({}), respond = null } = {}, work) {
    const previousFigmaStub = STUBS.get('./parsers/figma');
    const { FigmaParser, configureFigmaStreamReaderLauncher } = require('../parsers/figma');
    configureFigmaStreamReaderLauncher(inProcessFigmaReaderLauncher);
    class TokenOnlyFigmaParser extends FigmaParser {
      async getStoredToken() { return 'synthetic-figma-token'; }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: TokenOnlyFigmaParser }));
    const previousFetchHandler = testFetchHandler;
    const requests = [];
    const api = { version: '7' };
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    resetPolicyState(scheduler);
    const synthetic = await createSyntheticFigmaScanProject(name, 'entire-file');
    const key = synthetic.fileKey;
    const document = () => ({ version: api.version, role: 'viewer', editorType: 'figma', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page', children: [
      { id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'img-hero' }] },
    ] }] } });
    testFetchHandler = async (rawUrl) => {
      const url = new URL(rawUrl);
      const endpoint = `${url.pathname}${url.search}`;
      if (url.hostname !== 'api.figma.com') return syntheticFigmaAssetResponse(true);
      requests.push(endpoint);
      const answer = respond ? await respond(endpoint, { key, api }) : null;
      if (answer) return answer;
      const extra = headers(endpoint);
      if (endpoint === `/v1/files/${key}/meta`) {
        // A file role is not a seat (Bryant, 2026-12-02): Crate never reads one.
        return apiResponse(200, { file: { name: 'F', version: api.version, role: 'viewer', last_touched_at: '2026-12-01T10:00:00Z' } }, extra);
      }
      if (endpoint === `/v1/files/${key}?depth=1`) return apiResponse(200, { ...document(), lastModified: '2026-12-01T10:00:00Z' }, extra);
      if (endpoint === `/v1/files/${key}`) return apiResponse(200, document(), extra);
      if (endpoint === `/v1/files/${key}/images`) return apiResponse(200, { meta: { images: { 'img-hero': 'https://cdn.figma.test/hero.png' } } }, extra);
      return apiResponse(404, {}, extra);
    };
    try {
      return await work({ ...synthetic, key, requests, scheduler, api });
    } finally {
      configureFigmaStreamReaderLauncher(null);
      testFetchHandler = previousFetchHandler;
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
      resetPolicyState(scheduler);
    }
  }

  const trackedRow = (projectId) => storeInstance.data.projects.find(item => item.id === projectId).figmaSession.trackedFiles[0];
  const apiOnly = (requests) => requests.filter(request => request.startsWith('/v1/'));

  async function atLaterTime(offsetMs, work) {
    const realNow = Date.now;
    Date.now = () => realNow() + offsetMs;
    try {
      return await work();
    } finally {
      Date.now = realNow;
    }
  }

  schedulerTest('M2 + Bryant: every request is charged to its tier; a 200 teaches no plan or seat, and a file role is no seat', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r2 charges', { headers: () => ({ 'X-Figma-Plan-Tier': 'pro', 'X-Figma-Rate-Limit-Type': 'high' }) }, async ({ projectId, activationToken, key, requests, scheduler }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`, `/v1/files/${key}`, `/v1/files/${key}/images`]);
      const policy = metadataTestHooks.getFigmaRateLimitPolicy();
      assert.deepEqual(policy.records.files, {}, 'no plan is learned from a successful response');
      assert.equal(metadataTestHooks.getFigmaFileSeat(key), null, 'no seat is learned from a successful response or a file role');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
      const fallback = getFigmaRatesPerMinute(null, null);
      assert.ok(fallback[1] - scheduler.available(1, null) > 0.9, 'the document read is charged to tier 1 (Fable R2/R4)');
      assert.ok(fallback[2] - scheduler.available(2, null) > 1.9, 'the image map and /meta are charged to tier 2');
      assert.ok(fallback[3] - scheduler.available(3, null) > 0.9, '/meta is charged to tier 3');
      assert.equal(policy.record.monthly.files[fileHash(key)], 1, 'one tier 1 request this month, for this file');
      assert.deepEqual(metadataTestHooks.getFigmaPollVersionCost(projectId),
        { costs: [{ tier: 3, count: 1 }, { tier: 2, count: 1 }], plan: null }, 'version cost (Fable R7)');
    });
  });

  schedulerTest('Bryant: a genuine 429 teaches the plan, the seat and Retry-After; it is not counted toward the month', { timeout: 20000 }, async () => {
    const limited = { 'Retry-After': '120', 'X-Figma-Plan-Tier': 'starter', 'X-Figma-Rate-Limit-Type': 'low' };
    await withRealParserProject('PR-7 r2 learn from 429', {
      respond: (endpoint, { key }) => (endpoint === `/v1/files/${key}` ? apiResponse(429, {}, limited) : null),
    }, async ({ projectId, activationToken, key }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      const policy = metadataTestHooks.getFigmaRateLimitPolicy();
      assert.equal(metadataTestHooks.getFigmaFilePlan(key), 'starter');
      assert.equal(metadataTestHooks.getFigmaFileSeat(key), 'low', 'the seat, for this file (C1)');
      assert.equal(metadataTestHooks.getFigmaSeat(policy, 'starter'), 'low', 'the seat Crate paces the plan by (Fable R9)');
      assert.ok(policy.record.cooldowns.starter > Date.now() + 100_000 && policy.record.cooldowns.starter <= Date.now() + 121_000);
      assert.equal(policy.record.monthly.files[fileHash(key)], undefined, 'a refused request is not counted');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'capped-seat');
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId, project) > Date.now() + 100_000, 'Fable R8');
    });
  });

  schedulerTest('Bryant: with the plan or seat unknown a timer never spends tier 1; a change only says "use Scan Now"', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r2 unknown timer', {}, async ({ projectId, activationToken, key, requests, api }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), true, 'Scan Now reads');
      api.version = '8';
      requests.length = 0;
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`], 'only the tier 3 version check');
      let row = trackedRow(projectId);
      assert.equal(row.readDeferredReason, 'low-seat');
      assert.equal(row.warning, 'Figma file updated. Use Scan Now in Settings to read it.');
      // A Starter plan (capped) says why.
      learnPolicy({ plans: { [key]: 'starter' } });
      requests.length = 0;
      await atLaterTime(20 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), false);
      row = trackedRow(projectId);
      assert.match(row.warning, /^Figma file updated\. Use Scan Now in Settings to read it; this file's Figma plan allows only a few full reads a month\.$/);
      // A Dev/Full seat on a Professional file: the timer reads the change.
      resetPolicyState();
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      requests.length = 0;
      await atLaterTime(30 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), true, 'an open file is read on a timer');
    });
  });

  schedulerTest('Bryant: the first scan of a never-read file still runs with the plan unknown; a low seat\'s does not', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r2 initial', {}, async ({ projectId, activationToken, key, requests, api }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), true, 'the first scan reads');
      api.version = '8';
      requests.length = 0;
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial'));
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), false, 'a later initial scan is background');
    });
    await withRealParserProject('PR-7 r2 initial low', {}, async ({ projectId, activationToken, key, requests }) => {
      learnPolicy({ seat: 'low', seatFiles: [key] });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), false, 'PR-2: a low seat waits for Scan Now');
    });
  });

  schedulerTest('X8/X9: without /meta, a timer on a file not known to be open sends nothing, not even depth=1', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r2 no meta', {}, async ({ projectId, activationToken, key, requests }) => {
      metadataTestHooks.updateFigmaRequestState({ noMetaAt: Date.now() });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.deepEqual(apiOnly(requests).slice(0, 2), [`/v1/files/${key}?depth=1`, `/v1/files/${key}`], 'Scan Now uses the depth=1 source');
      for (const plans of [{}, { [key]: 'starter' }]) {
        resetPolicyState();
        metadataTestHooks.updateFigmaRequestState({ noMetaAt: Date.now() });
        learnPolicy({ plans });
        requests.length = 0;
        await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
        assert.deepEqual(apiOnly(requests), [], `no tier 1 version check (${JSON.stringify(plans)})`);
      }
    });
    // /meta refused (403): no depth=1 fallback on a timer.
    await withRealParserProject('PR-7 r2 meta 403', {
      respond: (endpoint, { key }) => (endpoint === `/v1/files/${key}/meta` ? apiResponse(403, {}) : null),
    }, async ({ projectId, activationToken, key, requests }) => {
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}?depth=1`), false);
    });
  });

  schedulerTest('BUDGET SCOPE: two files of one identity and plan share ONE allowance; so do two unknown-plan files and two View-seat files', () => {
    const { handleFigmaApiRequest, getFigmaMonthlyTier1Left } = metadataTestHooks;
    try {
      // Starter: file A spends the shared 6; file B is exhausted too.
      resetPolicyState();
      learnPolicy({ plans: { STARTERA: 'starter', STARTERB: 'starter' } });
      for (let index = 0; index < 6; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'STARTERA', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('STARTERA'), 0);
      assert.equal(getFigmaMonthlyTier1Left('STARTERB'), 0, 'per-file records never multiply the Starter allowance');
      // Unknown plans: one shared, most conservative allowance (6).
      resetPolicyState();
      for (let index = 0; index < 4; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'UNKNOWNA', status: 200 });
      handleFigmaApiRequest({ tier: 1, fileKey: 'UNKNOWNB', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('UNKNOWNA'), 1);
      assert.equal(getFigmaMonthlyTier1Left('UNKNOWNB'), 1, 'unknown-plan files share one bucket');
      // A View seat on two Professional files: one 20 for the label.
      resetPolicyState();
      learnPolicy({ seat: 'low', seatFiles: ['PROA'], plans: { PROA: 'pro', PROB: 'pro', ORGC: 'org' } });
      for (let index = 0; index < 15; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'PROA', status: 200 });
      for (let index = 0; index < 5; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'PROB', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('PROA'), 0);
      assert.equal(getFigmaMonthlyTier1Left('PROB'), 0, 'the View seat caps every file of the label, shared');
      assert.equal(getFigmaMonthlyTier1Left('ORGC'), null, 'another label has its own scope');
      // A View seat on a Starter file: the stricter cap, 6 (Neon B4).
      resetPolicyState();
      learnPolicy({ seat: 'low', plans: { STARTERV: 'starter' } });
      for (let index = 0; index < 4; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'STARTERV', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('STARTERV'), 2);
      // Requests before a plan is known count once it is (Neon M4).
      resetPolicyState();
      for (let index = 0; index < 5; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'LATERKEY', status: 200 });
      handleFigmaApiRequest({ tier: 1, fileKey: 'LATERKEY', status: 429, planTier: 'starter', retryAfterMs: 1000 });
      assert.equal(getFigmaMonthlyTier1Left('LATERKEY'), 1);
      // A request that never reached Figma, or a 429, is not counted.
      handleFigmaApiRequest({ tier: 1, fileKey: 'OFFLINEKEY', status: 0 });
      assert.equal(storedRecord().monthly.files[fileHash('OFFLINEKEY')], undefined);
      // Persisted, and last month's count does not carry over.
      const stored = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      assert.equal(stored.identities[testIdentity].monthly.files[fileHash('LATERKEY')], 5);
      stored.identities[testIdentity].monthly.month = '2000-01';
      storeInstance.set('figmaQuotaRecords', stored);
      assert.equal(getFigmaMonthlyTier1Left('LATERKEY'), 6);
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('B-R3 / Neon M1 / C1: a seat belongs to the file its 429 was for, in either order; a View seat caps its whole label', () => {
    const { handleFigmaApiRequest, getFigmaTier1Mode } = metadataTestHooks;
    const view = { status: 429, retryAfterMs: 1000, rateLimitType: 'low' };
    const full = { status: 429, retryAfterMs: 1000, rateLimitType: 'high' };
    try {
      for (const order of [['ORGB', 'PROA'], ['PROA', 'ORGB']]) {
        resetPolicyState();
        for (const fileKey of order) {
          handleFigmaApiRequest(fileKey === 'ORGB'
            ? { tier: 1, fileKey, planTier: 'org', ...view }
            : { tier: 1, fileKey, planTier: 'pro', ...full });
        }
        assert.equal(getFigmaTier1Mode('ORGB'), 'capped-seat', `${order}: the View-seat file stays capped`);
        assert.equal(getFigmaTier1Mode('PROA'), 'open', `${order}: the Full-seat file is open`);
      }
      // Two workspaces on the same tier: the View seat caps both files.
      resetPolicyState();
      handleFigmaApiRequest({ tier: 1, fileKey: 'ORGFULL', planTier: 'org', ...full });
      assert.equal(getFigmaTier1Mode('ORGFULL'), 'open');
      handleFigmaApiRequest({ tier: 1, fileKey: 'ORGVIEW', planTier: 'org', ...view });
      assert.equal(getFigmaTier1Mode('ORGVIEW'), 'capped-seat');
      assert.equal(getFigmaTier1Mode('ORGFULL'), 'capped-seat', 'Crate cannot tell two Organization workspaces apart');
      // A file of the plan that no 429 named is not open.
      resetPolicyState();
      handleFigmaApiRequest({ tier: 1, fileKey: 'PROA', planTier: 'pro', ...full });
      learnPolicy({ plans: { PROB: 'pro' } });
      assert.equal(getFigmaTier1Mode('PROB'), 'unknown', 'open is proven per file');
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('C9 / Y1 / Y8: per-minute buckets belong to one identity; another never uses them; a sign-out does not reset them', () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    try {
      resetPolicyState(scheduler);
      const identityA = testIdentity;
      scheduler.charge(3, 9, null);
      const afterA = scheduler.available(3, null);
      assert.ok(afterA < 2);
      metadataTestHooks.adoptFigmaIdentity('bbbbbbbbbbbbbbb2');
      assert.ok(scheduler.available(3, null) > 9, 'B starts with its own full budget (Y8)');
      metadataTestHooks.adoptFigmaIdentity(identityA);
      assert.ok(scheduler.available(3, null) < 2.5, 'A still has its spent budget');
      testAccountSession.publish('signed_out', '', null);
      testAccountSession.record = { identity: { id: 'test-account' } };
      testAccountSession.accessToken = 'synthetic-access';
      testAccountSession.accessExpiresAt = Date.now() + 3600000;
      testAccountSession.publish('signed_in', '', { id: 'test-account' });
      assert.ok(scheduler.available(3, null) < 2.5, 'a sign-out does not reset it (Y1)');
    } finally {
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('Y6 / Y7 / Y9 / C3: waits are clamped and never shortened; a future learned time is not fresh; a plan outlives 30 days while any identity waits on it', () => {
    const { handleFigmaApiRequest, getFigmaPlanCooldownUntil, getFigmaFilePlan } = metadataTestHooks;
    try {
      resetPolicyState();
      handleFigmaApiRequest({ tier: 1, fileKey: 'WAITKEY', status: 429, planTier: 'pro', retryAfterMs: 60 * DAY });
      assert.ok(storedRecord().cooldowns.pro <= Date.now() + 31 * DAY, 'clamped to 31 days (Y6)');
      handleFigmaApiRequest({ tier: 1, fileKey: 'WAITKEY', status: 429, planTier: 'pro', retryAfterMs: MINUTE });
      assert.ok(getFigmaPlanCooldownUntil('WAITKEY') > Date.now() + 30 * DAY, 'a later, shorter wait does not shorten it (Y7)');
      // A learned time in the future is not fresh (Y9).
      learnPolicy({ seat: 'high', plans: { FUTUREKEY: 'org' } });
      const future = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      future.files[fileHash('FUTUREKEY')].at = Date.now() + DAY;
      future.identities[testIdentity].files[fileHash('FUTUREKEY')].seatAt = Date.now() + DAY;
      storeInstance.set('figmaQuotaRecords', future);
      assert.equal(getFigmaFilePlan('FUTUREKEY'), null);
      assert.equal(metadataTestHooks.getFigmaFileSeat('FUTUREKEY'), null);
      // C3: a plan older than 30 days stays while ANOTHER identity waits on it.
      resetPolicyState();
      const owner = testIdentity;
      learnPolicy({ plans: { OLDKEY: 'starter' } });
      metadataTestHooks.adoptFigmaIdentity('ccccccccccccccc3');
      handleFigmaApiRequest({ tier: 3, fileKey: null, status: 429, retryAfterMs: 5 * MINUTE, planTier: 'starter' });
      metadataTestHooks.adoptFigmaIdentity(owner);
      const old = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      old.files[fileHash('OLDKEY')].at -= FIGMA_RATE_LIMITS.learnedStateMaxAgeMs;
      storeInstance.set('figmaQuotaRecords', old);
      assert.equal(getFigmaFilePlan('OLDKEY'), 'starter', 'kept while any identity waits on Starter');
      delete old.identities.ccccccccccccccc3;
      storeInstance.set('figmaQuotaRecords', old);
      assert.equal(getFigmaFilePlan('OLDKEY'), null, 'then it expires');
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('Y2 / Y3 / C10: another format version is not read; stores are bounded, and an eviction never drops a live wait', () => {
    const { adoptFigmaIdentity, handleFigmaApiRequest, getFigmaRateLimitPolicy } = metadataTestHooks;
    try {
      resetPolicyState();
      learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
      for (const version of [2, 4]) {
        const other = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
        other.version = version;
        storeInstance.set('figmaQuotaRecords', other);
        assert.equal(getFigmaRateLimitPolicy().records.current, null, `version ${version} is ignored`);
      }
      // Round 2's single-identity key held raw file keys: it is removed.
      storeInstance.set('figmaRateLimitPolicy', { version: 2, filePlans: { RAWKEY: { plan: 'pro', at: Date.now() } } });
      getFigmaRateLimitPolicy();
      assert.equal(storeInstance.get('figmaRateLimitPolicy', null), null);
      // Identities: at most 16, the oldest without a live wait goes first.
      resetPolicyState();
      const waiting = testIdentity;
      handleFigmaApiRequest({ tier: 3, fileKey: null, status: 429, retryAfterMs: 10 * MINUTE });
      for (let index = 0; index < 20; index++) adoptFigmaIdentity(index.toString(16).padStart(16, 'd'));
      const records = storeInstance.get('figmaQuotaRecords');
      assert.ok(Object.keys(records.identities).length <= 17, `${Object.keys(records.identities).length} identities`);
      assert.ok(records.identities[waiting] && records.identities[waiting].cooldowns.unknown > Date.now(), 'the waiting identity is kept');
      // Files: at most 1000 plans; a plan with a live wait is kept.
      resetPolicyState();
      handleFigmaApiRequest({ tier: 1, fileKey: 'FIRSTPLAN', status: 429, planTier: 'starter', retryAfterMs: 10 * MINUTE });
      const bulk = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      // The waited-on plan is the oldest entry: eviction must skip it.
      for (let index = 0; index < 1005; index++) bulk.files[`f${index.toString(16).padStart(15, '0')}`.replace('f', 'e')] = { plan: 'pro', at: Date.now() };
      storeInstance.set('figmaQuotaRecords', bulk);
      handleFigmaApiRequest({ tier: 1, fileKey: 'LASTPLAN', status: 429, planTier: 'org', retryAfterMs: 1000 });
      const bounded = storeInstance.get('figmaQuotaRecords');
      assert.ok(Object.keys(bounded.files).length <= 1001, `${Object.keys(bounded.files).length} plans`);
      assert.equal(bounded.files[fileHash('FIRSTPLAN')].plan, 'starter', 'a plan with a live wait is not evicted');
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('Round 4 item 5: no estimate on screen; a successful read stays a success at 3 left and at 0; Scan Now still tries at 0', { timeout: 20000 }, async () => {
    for (const plans of [true, false]) {
      await withRealParserProject(`PR-7 r4 no estimate ${plans}`, {}, async ({ projectId, activationToken, key, requests, api }) => {
        if (plans) learnPolicy({ plans: { [key]: 'starter' } });
        for (const [used, label] of [[2, '3 left'], [FIGMA_RATE_LIMITS.monthlyTier1.starter, '0 left']]) {
          learnPolicy({ files: { [key]: used } });
          api.version = String(Number(api.version) + 1);
          requests.length = 0;
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
          assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), true, `${label}: Scan Now reads`);
          const row = trackedRow(projectId);
          assert.equal(row.warning ?? null, null, `${label}: no estimate note (${plans ? 'Starter' : 'unknown plan'})`);
          assert.equal(row.fileFetchStatus, 'success');
          const workspace = await callIpcRaw('projects:get-asset-workspace', projectId);
          assert.equal(workspace.trackedFigmaFiles[0].figmaScanStatus, 'ready', `${label}: the row shows success`);
        }
        assert.ok(metadataTestHooks.getFigmaMonthlyTier1Left(key) === 0, 'the estimate is still kept internally');
      });
    }
  });

  schedulerTest('X6: a 429 that names no plan holds a file of a known plan too; F5: no cooldown for another plan', () => {
    const { handleFigmaApiRequest, getFigmaPlanCooldownUntil } = metadataTestHooks;
    try {
      resetPolicyState();
      learnPolicy({ plans: { PROKEY: 'pro', ORGKEY: 'org' } });
      handleFigmaApiRequest({ tier: 1, fileKey: 'PROKEY', status: 429, retryAfterMs: 5 * MINUTE });
      assert.ok(getFigmaPlanCooldownUntil('PROKEY') > Date.now());
      assert.equal(getFigmaPlanCooldownUntil('ORGKEY'), 0, 'a cooldown is per plan');
      handleFigmaApiRequest({ tier: 3, fileKey: null, status: 429, retryAfterMs: 5 * MINUTE });
      assert.ok(getFigmaPlanCooldownUntil('ORGKEY') > Date.now(), 'a 429 with no plan holds every file');
    } finally {
      resetPolicyState();
    }
  });

  // A project whose /meta answer runs `onMeta` first (as a 429 on another
  // request of the same plan would change the policy meanwhile).
  async function withPolicyChangeAtMeta(name, onMeta, work) {
    let armed = false;
    await withRealParserProject(name, {
      respond: (endpoint, { key }) => {
        if (armed && endpoint === `/v1/files/${key}/meta`) onMeta(key);
        return null;
      },
    }, async (context) => {
      learnPolicy({ seat: 'high', plans: { [context.key]: 'pro' } });
      await metadataTestHooks.runFigmaPollWithTrigger(context.projectId, context.activationToken, 'manual');
      context.api.version = '8';
      context.requests.length = 0;
      armed = true;
      await work(context);
    });
  }

  schedulerTest('X7 + Neon M1: a cooldown that starts during a timer poll stops its read', { timeout: 20000 }, async () => {
    await withPolicyChangeAtMeta('PR-7 r2 timer cooldown', () => learnPolicy({ cooldowns: { pro: Date.now() + 10 * MINUTE } }), async ({ projectId, activationToken, key, requests }) => {
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`], 'the read gate reads the cooldown when it decides');
      assert.match(trackedRow(projectId).warning || '', /^Figma asked Crate to wait before reading this file again\. Crate can read it in about \d+ min\.$/);
    });
  });

  schedulerTest('X1 + P3: a cooldown that starts during the package scan stops its read; it fails closed', { timeout: 20000 }, async () => {
    await withPolicyChangeAtMeta('PR-7 r2 package cooldown', () => learnPolicy({ cooldowns: { pro: Date.now() + 10 * MINUTE } }), async ({ projectId, key, requests }) => {
      const scan = await callIpcRaw('projects:pre-package-scan', projectId);
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`], 'the package\'s read is not sent');
      assert.ok(scan && scan.error, 'and the package scan fails closed');
    });
  });

  schedulerTest('Neon M1: a Starter plan learned during a timer poll applies to its decision', { timeout: 20000 }, async () => {
    await withPolicyChangeAtMeta('PR-7 r2 plan learned', (key) => learnPolicy({ plans: { [key]: 'starter' } }), async ({ projectId, activationToken, key, requests }) => {
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer'));
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`]);
      // The row says to use Scan Now (capped), not that a budget wait ends
      // "within 1 min" (Neon M1).
      const row = trackedRow(projectId);
      assert.equal(row.readDeferredReason, 'low-seat');
      assert.match(row.warning, /Use Scan Now in Settings to read it; this file's Figma plan allows only a few full reads a month\.$/);
    });
  });

  schedulerTest('Fable F4: Crate\'s monthly estimate at 0 does not block a package scan', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r2 package at zero', {}, async ({ projectId, activationToken, key, requests }) => {
      learnPolicy({ plans: { [key]: 'starter' } });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      learnPolicy({ files: { [key]: FIGMA_RATE_LIMITS.monthlyTier1.starter } });
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left(key), 0);
      requests.length = 0;
      const scan = await callIpcRaw('projects:pre-package-scan', projectId);
      assert.equal(scan && scan.error ? scan.error : null, null, 'the package scan is not refused by the estimate');
      assert.ok(apiOnly(requests).includes(`/v1/files/${key}/meta`), 'it checked the version');
    });
  });

  schedulerTest('P3: a cooldown known before the package scan: nothing is sent and it fails closed', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r2 package held', {}, async ({ projectId, requests }) => {
      learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
      const held = await callIpcRaw('projects:pre-package-scan', projectId);
      assert.deepEqual(apiOnly(requests), [], 'nothing is sent');
      assert.ok(held && held.error);
    });
  });

  schedulerTest('Neon B3: a candidate token\'s check is not reported: a failed or foreign candidate changes nothing', async () => {
    const { FigmaParser } = require('../parsers/figma');
    const previousFetchHandler = testFetchHandler;
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    try {
      resetPolicyState(scheduler);
      learnPolicy({ seat: 'high', plans: { PROKEY: 'pro' } });
      const before = JSON.stringify(storeInstance.get('figmaQuotaRecords'));
      const tier3 = scheduler.available(3, null);
      testFetchHandler = async () => apiResponse(429, {}, { 'Retry-After': '3600', 'X-Figma-Rate-Limit-Type': 'low', 'X-Figma-Plan-Tier': 'starter' });
      const refused = await new FigmaParser().verifyTokenCandidate('candidate-token');
      assert.equal(refused.valid, false);
      assert.equal(JSON.stringify(storeInstance.get('figmaQuotaRecords')), before, 'no seat, plan or cooldown from a candidate');
      assert.ok(Math.abs(scheduler.available(3, null) - tier3) < 0.01, 'and nothing charged');
      testFetchHandler = async () => apiResponse(200, { id: '123456789' }, { 'X-Figma-Rate-Limit-Type': 'low' });
      const accepted = await new FigmaParser().verifyTokenCandidate('candidate-token', { identityKey: metadataTestHooks.getFigmaQuotaKeyer().identity });
      assert.match(accepted.identity, /^[0-9a-f]{16}$/);
      assert.equal(JSON.stringify(storeInstance.get('figmaQuotaRecords')), before);
    } finally {
      testFetchHandler = previousFetchHandler;
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('P4 / B-R1: every identity keeps its own record; switching only points at another; nothing is deleted', () => {
    const { adoptFigmaIdentity, handleFigmaApiRequest, getFigmaRateLimitPolicy } = metadataTestHooks;
    try {
      resetPolicyState();
      const identityA = testIdentity;
      handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 200 });
      handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 429, retryAfterMs: 5 * MINUTE, planTier: 'starter', rateLimitType: 'low' });
      assert.equal(adoptFigmaIdentity(identityA).same, true);
      let policy = getFigmaRateLimitPolicy();
      assert.equal(metadataTestHooks.getFigmaFileSeat('IDKEY'), 'low', 'the seat is kept (X4)');
      assert.equal(metadataTestHooks.getFigmaFilePlan('IDKEY'), 'starter');
      assert.ok(policy.record.cooldowns.starter > Date.now());
      assert.equal(policy.record.monthly.files[fileHash('IDKEY')], 1);
      // Another identity: its own empty record; A's stays.
      assert.equal(adoptFigmaIdentity('aaaaaaaaaaaaaaa2').same, false);
      policy = getFigmaRateLimitPolicy();
      assert.deepEqual([policy.record.cooldowns, policy.record.files, policy.record.monthly.files], [{}, {}, {}]);
      assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil('IDKEY'), 0, 'B is not held by A\'s wait');
      assert.ok(storedRecord(identityA).cooldowns.starter > Date.now(), 'B does not clear A');
      // A again: everything is there.
      assert.equal(adoptFigmaIdentity(identityA).same, false);
      assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil('IDKEY') > Date.now());
      assert.equal(getFigmaRateLimitPolicy().record.monthly.files[fileHash('IDKEY')], 1);
      // An unknown identity points at nothing; with no identity every
      // record's waits hold every file (conservative).
      assert.equal(adoptFigmaIdentity(null).same, false);
      assert.ok(storedRecord(identityA), 'nothing is deleted');
      assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil('IDKEY') > Date.now());
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('B-R1 (f): a restart (memory dropped, records reloaded) and a launch that finds the Crate session expired keep the waits and counts', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r3 restart', {}, async ({ projectId, activationToken, key, requests }) => {
      learnPolicy({ plans: { [key]: 'starter' }, files: { [key]: 4 }, cooldowns: { starter: Date.now() + 20 * MINUTE } });
      metadataTestHooks.simulateFigmaRestartForTest();
      testAccountSession.publish('expired', '', null);
      testAccountSession.record = { identity: { id: 'test-account' } };
      testAccountSession.accessToken = 'synthetic-access';
      testAccountSession.accessExpiresAt = Date.now() + 3600000;
      testAccountSession.publish('signed_in', '', { id: 'test-account' });
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.deepEqual(apiOnly(requests), [], 'nothing is sent during the kept wait');
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left(key), 2, 'the count is kept');
    });
  });

  schedulerTest('D5: an unreadable key is never replaced, and Crate is conservative: no open file, no first read, every wait holds', { timeout: 20000 }, async () => {
    const { FigmaQuotaSecretStore } = require('../parsers/figma-credential-store');
    const userData = path.join(require('os').tmpdir(), `crate-pr7-quota-key-${process.pid}-${Date.now()}`);
    fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
    try {
      const secretStore = new FigmaQuotaSecretStore({ safeStorage: globalThis.__crateFakeSafeStorage, userDataPath: userData, logger: { warn() {} } });
      const secret = secretStore.readOrCreate();
      assert.equal(secret.length, 32, 'created once');
      assert.deepEqual(secretStore.readOrCreate(), secret, 'and read back');
      const secretPath = path.join(userData, 'secrets', 'figma-quota-key.bin');
      assert.equal(fs.statSync(secretPath).mode & 0o777, 0o600);
      assert.match(fs.readFileSync(secretPath, 'utf8'), /^fake-safe:/, 'stored through safeStorage.encryptString');
      fs.writeFileSync(secretPath, 'not-decryptable');
      assert.equal(secretStore.readOrCreate(), null, 'unreadable: unavailable');
      assert.equal(fs.readFileSync(secretPath, 'utf8'), 'not-decryptable', 'and never replaced');
      globalThis.__crateFakeSafeStorage.available = false;
      assert.equal(new FigmaQuotaSecretStore({ safeStorage: globalThis.__crateFakeSafeStorage, userDataPath: path.join(userData, 'x') }).readOrCreate(), null);
      globalThis.__crateFakeSafeStorage.available = true;
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
    await withRealParserProject('PR-7 r3 no key', {}, async ({ projectId, activationToken, key, requests, api }) => {
      // An open file and a wait under ANOTHER identity, then the key is lost.
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const other = 'ddddddddddddddd4';
      const records = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      records.identities[other] = { usedAt: Date.now(), cooldowns: { org: Date.now() + 10 * MINUTE }, files: {}, monthly: { month: records.identities[testIdentity].monthly.month, files: {}, planTotals: {} } };
      storeInstance.set('figmaQuotaRecords', records);
      assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil(key), 0, 'with the key, another identity\'s wait does not hold this one');
      metadataTestHooks.configureFigmaQuotaSecretStore({ readOrCreate: () => null });
      try {
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown', 'no open file without the key');
        // No wait yet: the first scan of this never-read file reads nothing.
        const withoutWait = JSON.parse(JSON.stringify(records));
        delete withoutWait.identities[other];
        storeInstance.set('figmaQuotaRecords', withoutWait);
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.ok(apiOnly(requests).includes(`/v1/files/${key}/meta`), 'the first scan checked the version');
        assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), false, 'no automatic first read without the key');
        // Another identity's wait now holds this file too.
        storeInstance.set('figmaQuotaRecords', records);
        assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil(key) > Date.now(), 'every recorded wait holds every file');
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.deepEqual(apiOnly(requests), [], 'nothing is sent during a wait, even without the key');
      } finally {
        metadataTestHooks.configureFigmaQuotaSecretStore(new FigmaQuotaSecretStore({
          safeStorage: globalThis.__crateFakeSafeStorage, userDataPath: path.join(TEST_HOME, 'user-data'),
        }));
      }
      void api;
    });
  });

  schedulerTest('D5 / privacy: the stored records hold no Figma user id, email or file key; deleting the app data (store and key) leaves nothing that applies', { timeout: 20000 }, async () => {
    const { FigmaParser } = require('../parsers/figma');
    const previousFetchHandler = testFetchHandler;
    try {
      resetPolicyState();
      testFetchHandler = async () => apiResponse(200, { id: '987654321', email: 'synthetic-user@example.invalid', handle: 'Synthetic' });
      const keyer = metadataTestHooks.getFigmaQuotaKeyer();
      const verified = await new FigmaParser().verifyTokenCandidate('candidate-token', { identityKey: keyer.identity });
      assert.equal(verified.identity, keyer.identity('987654321'));
      metadataTestHooks.adoptFigmaIdentity(verified.identity);
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'PRIVATEFILEKEY', status: 200 });
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'PRIVATEFILEKEY', status: 429, planTier: 'pro', rateLimitType: 'high', retryAfterMs: 1000 });
      const persisted = JSON.stringify(storeInstance.get('figmaQuotaRecords'));
      for (const raw of ['987654321', 'synthetic-user', 'example.invalid', 'PRIVATEFILEKEY', 'candidate-token']) {
        assert.equal(persisted.includes(raw), false, `no ${raw} in the records`);
      }
      assert.ok(persisted.includes(verified.identity) && persisted.includes(fileHash('PRIVATEFILEKEY')), 'only keyed hashes');
      const oldFileHash = fileHash('PRIVATEFILEKEY');
      // Full app-data deletion removes the store and the key: nothing applies.
      storeInstance.delete('figmaQuotaRecords');
      const { FigmaQuotaSecretStore } = require('../parsers/figma-credential-store');
      fs.rmSync(path.join(TEST_HOME, 'user-data', 'secrets', 'figma-quota-key.bin'), { force: true });
      metadataTestHooks.configureFigmaQuotaSecretStore(new FigmaQuotaSecretStore({
        safeStorage: globalThis.__crateFakeSafeStorage, userDataPath: path.join(TEST_HOME, 'user-data'),
      }));
      assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil('PRIVATEFILEKEY'), 0);
      assert.notEqual(metadataTestHooks.getFigmaQuotaKeyer().identity('987654321'), verified.identity, 'a new key');
      assert.notEqual(metadataTestHooks.getFigmaQuotaKeyer().file('PRIVATEFILEKEY'), oldFileHash, 'file hashes depend on the key');
    } finally {
      testFetchHandler = previousFetchHandler;
      resetPolicyState();
    }
  });

  schedulerTest('C5: a stored token with no known identity is identified with one /me before its first request', { timeout: 20000 }, async () => {
    let meRequests = 0;
    await withRealParserProject('PR-7 r3 upgrader', {
      respond: (endpoint) => {
        if (endpoint !== '/v1/me') return null;
        meRequests += 1;
        return apiResponse(200, { id: 'upgrader-user' });
      },
    }, async ({ projectId, activationToken, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(null);
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(meRequests, 1);
      assert.equal(apiOnly(requests)[0], '/v1/me', 'before the first Figma request');
      const expected = metadataTestHooks.getFigmaQuotaKeyer().identity('upgrader-user');
      assert.equal(metadataTestHooks.getFigmaRateLimitPolicy().identity, expected);
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(meRequests, 1, 'once');
    });
  });

  schedulerTest('Y5: the connect\'s /me is charged to the adopted identity', { timeout: 20000 }, async () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    const previousFetchHandler = testFetchHandler;
    try {
      resetPolicyState(scheduler);
      testFetchHandler = async () => apiResponse(200, { id: 'connect-user' });
      const result = await callIpcRaw('figma:connect', 'figd_synthetic-connect-token');
      assert.equal(result.success, true);
      const adopted = metadataTestHooks.getFigmaQuotaKeyer().identity('connect-user');
      assert.equal(metadataTestHooks.getFigmaRateLimitPolicy().identity, adopted);
      assert.ok(getFigmaRatesPerMinute(null, null)[3] - scheduler.available(3, null) > 0.9, 'its tier 3 budget paid for /me');
      await callIpcRaw('figma:disconnect');
    } finally {
      testFetchHandler = previousFetchHandler;
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('B-R4 / D2 / C6: a dropped document stream is retried only for an open file; otherwise one request and "use Scan Now"', { timeout: 30000 }, async () => {
    for (const open of ['unknown', false, true]) {
      let documentRequests = 0;
      await withRealParserProject(`PR-7 r3 dropped ${open}`, {
        respond: (endpoint, { key }) => {
          if (endpoint !== `/v1/files/${key}`) return null;
          documentRequests += 1;
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        },
      }, async ({ projectId, activationToken, key }) => {
        if (open === true) learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        else if (open === false) learnPolicy({ plans: { [key]: 'starter' }, files: { [key]: FIGMA_RATE_LIMITS.monthlyTier1.starter } });
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.equal(documentRequests, open === true ? 2 : 1, open === true ? 'an open file is retried once' : `one read pass, no retry (${open})`);
        if (open !== true) {
          assert.match(trackedRow(projectId).warning || '', /Use Scan Now in Settings to try again\./);
          assert.doesNotMatch(trackedRow(projectId).warning || '', /try again on the next scan/);
        }
      });
    }
  });

  schedulerTest('Y4 / Y12: a first scan of a file this project and identity already read sends no tier 1; a first scan respects a wait that starts during it', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r3 first scan read before', {}, async ({ projectId, activationToken, key, requests }) => {
      metadataTestHooks.updateFigmaRequestState({ noMetaAt: Date.now() });
      // Fix round 5: the account's read alone no longer blocks a project's
      // first scan; this project's own first scan must have read too.
      learnPolicy({ readFiles: [key], firstScans: [[projectId, key]] });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.deepEqual(apiOnly(requests), [], 'no depth=1 and no read (Y4, C8)');
    });
    let armed = false;
    await withRealParserProject('PR-7 r3 first scan wait', {
      respond: (endpoint, { key }) => {
        if (armed && endpoint === `/v1/files/${key}/meta`) learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
        return null;
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      armed = true;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`], 'the first read is not sent (Y12)');
    });
  });

  // ---------- PR-7 fix round 4 ----------

  const figmaDocumentPayload = (version = '1') => ({ version, lastModified: '2026-12-01T10:00:00Z', document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '1:1', type: 'CANVAS', name: 'Page', children: [{ id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'img-hero' }] }] },
  ] } });
  // Answers for one extra file key the test links itself.
  const answerFor = (fileKey, { meta = 200 } = {}) => (endpoint) => {
    if (!endpoint.startsWith(`/v1/files/${fileKey}`)) return null;
    if (endpoint.startsWith(`/v1/files/${fileKey}/meta`)) {
      return meta === 200
        ? apiResponse(200, { file: { name: 'F', version: '1', last_touched_at: '2026-12-01T10:00:00Z' } })
        : apiResponse(meta, {});
    }
    if (endpoint.startsWith(`/v1/files/${fileKey}/images`)) return apiResponse(200, { meta: { images: { 'img-hero': 'https://cdn.figma.test/hero.png' } } });
    return apiResponse(200, figmaDocumentPayload());
  };
  const tier1For = (requests, fileKey) => apiOnly(requests).filter(endpoint => endpoint.startsWith(`/v1/files/${fileKey}`) &&
    !endpoint.startsWith(`/v1/files/${fileKey}/meta`) && !endpoint.startsWith(`/v1/files/${fileKey}/images`));
  async function waitFor(predicate, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return !!(await predicate());
  }

  schedulerTest('Round 4 item 1 (Neon B1): a new Current Page project created with a link reads on its first scan', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r4 host', { respond: answerFor('NEWPAGEKEY1') }, async ({ requests }) => {
      const created = await callIpcRaw('projects:create', 'PR-7 r4 new page', 'branding', 'current-page',
        'https://www.figma.com/file/NEWPAGEKEY1/New-Design?page-id=1%3A1');
      assert.ok(created && created.id, JSON.stringify(created));
      const row = () => {
        const project = storeInstance.data.projects.find(item => item.id === created.id);
        return project && project.figmaSession && project.figmaSession.trackedFiles[0];
      };
      assert.ok(await waitFor(() => row() && row().fileFetchStatus === 'success'), `the first scan read it: ${JSON.stringify(row())}`);
      assert.equal(row().assetFetchStatus, 'success');
      assert.ok(tier1For(requests, 'NEWPAGEKEY1').length >= 2, 'the link check, then the read');
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile('NEWPAGEKEY1'), true, 'noted as read by the scan');
      await callIpcRaw('projects:delete', created.id);
    });
  });

  schedulerTest('Round 4 item 1: a link check alone does not mark a file as read; a scan does', () => {
    try {
      resetPolicyState();
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'LINKCHECKED', status: 200 });
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile('LINKCHECKED'), false);
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Used('unknown'), 1, 'but it is counted');
      metadataTestHooks.markFigmaFilesReadByIdentity(['LINKCHECKED']);
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile('LINKCHECKED'), true);
      // EM8: a read time in the future is not a read.
      const records = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      records.identities[testIdentity].files[fileHash('LINKCHECKED')].readAt = Date.now() + DAY;
      storeInstance.set('figmaQuotaRecords', records);
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile('LINKCHECKED'), false);
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('Round 4 item 2 (Neon B2, Fable B2): a connect whose /meta is refused (403 or 404) sends no tier 1 for unknown or capped files', { timeout: 30000 }, async () => {
    for (const status of [403, 404]) {
      for (const capped of [false, true]) {
        await withRealParserProject(`PR-7 r4 connect ${status} ${capped}`, {
          respond: (endpoint) => {
            if (endpoint === '/v1/me') return apiResponse(200, { id: 'r4-connect-user' });
            if (/^\/v1\/files\/[^/?]+\/meta/.test(endpoint)) return apiResponse(status, {});
            return null;
          },
        }, async ({ projectId, key, requests }) => {
          await callIpcRaw('projects:pause', projectId);
          const adopted = metadataTestHooks.getFigmaQuotaKeyer().identity('r4-connect-user');
          metadataTestHooks.adoptFigmaIdentity(adopted);
          if (capped) learnPolicy({ plans: { [key]: 'starter' }, files: { [key]: FIGMA_RATE_LIMITS.monthlyTier1.starter } });
          requests.length = 0;
          assert.equal((await callIpcRaw('figma:connect', 'figd_r4-connect-token')).success, true);
          assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
          // The check asked /meta, or (once a refused /meta was recorded
          // for this token) nothing at all.
          const metaRequests = apiOnly(requests).filter(endpoint => endpoint.endsWith('/meta'));
          assert.ok(metaRequests.length >= 1, 'the connect checked with /meta');
          const tier1 = apiOnly(requests).filter(endpoint => /^\/v1\/files\/[^/?]+(\?|$|\/nodes)/.test(endpoint));
          assert.deepEqual(tier1, [], `${status}, ${capped ? 'capped at 0' : 'unknown'}: no tier 1`);
          if (capped) assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left(key), 0, 'the count did not move');
          await callIpcRaw('figma:disconnect');
        });
      }
    }
  });

  schedulerTest('Round 4 item 3 (Fable M1, Neon L1): a 429 on the upgrader\'s /me is a real wait: nothing else is sent, anywhere', { timeout: 30000 }, async () => {
    for (const retryAfter of ['120', null]) {
      let meRequests = 0;
      await withRealParserProject(`PR-7 r4 upgrader 429 ${retryAfter}`, {
        respond: (endpoint) => {
          if (endpoint !== '/v1/me') return null;
          meRequests += 1;
          return apiResponse(429, {}, retryAfter ? { 'Retry-After': retryAfter } : {});
        },
      }, async ({ projectId, activationToken, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(null);
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.deepEqual(apiOnly(requests), ['/v1/me'], 'only the /me');
        const wait = storeInstance.get('figmaQuotaRecords').unkeyed.cooldowns.unknown;
        const expected = retryAfter ? 120_000 : 10 * MINUTE;
        assert.ok(wait > Date.now() + expected - 5000 && wait <= Date.now() + expected, 'recorded as a wait');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        const scan = await callIpcRaw('projects:pre-package-scan', projectId);
        assert.ok(scan && scan.error, 'the package scan fails closed');
        const created = await callIpcRaw('projects:create', 'PR-7 r4 during wait', 'branding', 'entire-file',
          'https://www.figma.com/file/WAITKEYNEW1/Wait');
        assert.equal(created && created.error, 'figma_rate_limited');
        assert.deepEqual(apiOnly(requests), ['/v1/me'], 'nothing more, not even another /me');
        assert.equal(meRequests, 1);
      });
    }
  });

  schedulerTest('Round 4 items 1 and 3: a package scan\'s read is noted; with a key but no identity nothing is read on its own; no /me is sent during a wait', { timeout: 30000 }, async () => {
    let meRequests = 0;
    await withRealParserProject('PR-7 r4 notes and waits', {
      respond: (endpoint) => {
        if (endpoint !== '/v1/me') return null;
        meRequests += 1;
        return apiResponse(500, {});
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      // A package scan that reads the file notes it as read.
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile(key), false);
      await callIpcRaw('projects:pre-package-scan', projectId);
      assert.ok(apiOnly(requests).includes(`/v1/files/${key}`), 'the package scan read it');
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile(key), true);
      // With a key but no identity, a never-read file is not read on its own.
      resetPolicyState();
      metadataTestHooks.adoptFigmaIdentity(null);
      const fresh = await createSyntheticFigmaScanProject('PR-7 r4 no identity', 'entire-file');
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(fresh.projectId, fresh.activationToken, 'initial');
      assert.equal(apiOnly(requests).includes(`/v1/files/${fresh.fileKey}`), false, 'no automatic first read without an identity');
      // During a wait nothing is sent, not even the upgrader's /me.
      resetPolicyState();
      metadataTestHooks.adoptFigmaIdentity(null);
      learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
      metadataTestHooks.resetFigmaIdentityLearningForTest();
      meRequests = 0;
      requests.length = 0;
      const scan = await callIpcRaw('projects:pre-package-scan', fresh.projectId);
      assert.ok(scan && scan.error);
      metadataTestHooks.resetFigmaIdentityLearningForTest();
      const created = await callIpcRaw('projects:create', 'PR-7 r4 link during wait', 'branding', 'entire-file',
        'https://www.figma.com/file/WAITLINKKEY/Wait');
      assert.equal(created && created.error, 'figma_rate_limited');
      assert.deepEqual(apiOnly(requests), [], 'nothing, not even /me');
      assert.equal(meRequests, 0);
      void activationToken;
    });
  });

  schedulerTest('Round 4 C5 sites (Fable Z13/Z14, Neon EM5/EM6/EM7): the upgrader\'s /me runs before a package scan and a link check, and a failed one waits 10 min', { timeout: 30000 }, async () => {
    let meStatus = 200;
    let meRequests = 0;
    await withRealParserProject('PR-7 r4 C5 sites', {
      respond: (endpoint) => {
        if (endpoint === '/v1/me') {
          meRequests += 1;
          return meStatus === 200 ? apiResponse(200, { id: 'upgrader-r4' }) : apiResponse(meStatus, {});
        }
        return answerFor('C5LINKKEY1')(endpoint);
      },
    }, async ({ projectId, activationToken, requests }) => {
      // A failed /me is retried at most every 10 minutes.
      metadataTestHooks.adoptFigmaIdentity(null);
      metadataTestHooks.resetFigmaIdentityLearningForTest();
      meStatus = 500;
      meRequests = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(meRequests, 1, 'once in 10 minutes');
      await atLaterTime(11 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual'));
      assert.equal(meRequests, 2, 'again after 10 minutes');
      // Before a package scan.
      meStatus = 200;
      metadataTestHooks.adoptFigmaIdentity(null);
      metadataTestHooks.resetFigmaIdentityLearningForTest();
      requests.length = 0;
      await callIpcRaw('projects:pre-package-scan', projectId);
      assert.equal(apiOnly(requests)[0], '/v1/me', 'before the package scan\'s first request');
      assert.ok(metadataTestHooks.getFigmaRateLimitPolicy().identity);
      // Before a link check.
      metadataTestHooks.adoptFigmaIdentity(null);
      requests.length = 0;
      const created = await callIpcRaw('projects:create', 'PR-7 r4 C5 link', 'branding', 'entire-file',
        'https://www.figma.com/file/C5LINKKEY1/Link');
      assert.equal(apiOnly(requests)[0], '/v1/me', 'before the link check');
      if (created && created.id) await callIpcRaw('projects:delete', created.id);
    });
  });

  schedulerTest('Round 4 item 4 (Fable M2, Neon M1, Fable Z15/Z4/Z6, Neon EM1-EM4): counts are never dropped; a wait with no identity holds a known one', () => {
    const { handleFigmaApiRequest, getFigmaMonthlyTier1Used, adoptFigmaIdentity, getFigmaPlanCooldownUntil } = metadataTestHooks;
    try {
      // A key but no identity: counts are kept across reads (Z15, Neon M1).
      resetPolicyState();
      adoptFigmaIdentity(null);
      for (let index = 0; index < 4; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'NOIDKEY', status: 200 });
      assert.equal(getFigmaMonthlyTier1Used('unknown'), 4);
      assert.equal(storeInstance.get('figmaQuotaRecords').unkeyed.monthly.files[fileHash('NOIDKEY')], 4);
      // A wait recorded with no identity holds a known identity's files (Z4, EM1).
      handleFigmaApiRequest({ tier: 3, fileKey: null, status: 429, retryAfterMs: 5 * MINUTE });
      adoptFigmaIdentity('aaaaaaaaaaaaaaa9');
      assert.ok(getFigmaPlanCooldownUntil('ANYKEY') > Date.now());
      // Per-identity files are bounded and an evicted file's count is folded (EM3, EM4).
      resetPolicyState();
      const many = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      const record = many.identities[testIdentity];
      for (let index = 0; index < 600; index++) {
        const hash = `b${index.toString(16).padStart(15, '0')}`;
        record.files[hash] = { seat: null, seatAt: null, readAt: Date.now() };
        record.monthly.files[hash] = 1;
      }
      storeInstance.set('figmaQuotaRecords', many);
      handleFigmaApiRequest({ tier: 1, fileKey: 'ONEMORE', status: 200 });
      const bounded = storeInstance.get('figmaQuotaRecords').identities[testIdentity];
      assert.ok(Object.keys(bounded.files).length <= 500, `${Object.keys(bounded.files).length} files`);
      assert.ok(Object.keys(bounded.monthly.files).length <= 500);
      assert.equal(getFigmaMonthlyTier1Used('unknown'), 601, 'every count kept');
      // An identity with counts this month, or the current one, is never evicted (Z6, Fable L2).
      resetPolicyState();
      const oldest = testIdentity;
      handleFigmaApiRequest({ tier: 1, fileKey: 'COUNTEDKEY', status: 200 });
      const aged = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      aged.identities[oldest].usedAt = 1;
      storeInstance.set('figmaQuotaRecords', aged);
      for (let index = 0; index < 20; index++) adoptFigmaIdentity(index.toString(16).padStart(16, 'c'));
      assert.ok(storeInstance.get('figmaQuotaRecords').identities[oldest], 'its counts are kept');
      // The current identity is never evicted, even as the oldest (Z6).
      const currentFirst = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
      const current = currentFirst.current;
      for (let index = 0; index < 20; index++) {
        currentFirst.identities[index.toString(16).padStart(16, 'f')] = { usedAt: 10 + index, cooldowns: {}, files: {}, monthly: { month: currentFirst.identities[current].monthly.month, files: {}, planTotals: {} } };
      }
      currentFirst.identities[current].usedAt = 0;
      storeInstance.set('figmaQuotaRecords', currentFirst);
      metadataTestHooks.markFigmaFilesReadByIdentity(['EVICTWRITE']);
      assert.ok(storeInstance.get('figmaQuotaRecords').identities[current], 'the current identity is never evicted');
      // EM2: identities and files are keyed apart.
      const keyer = metadataTestHooks.getFigmaQuotaKeyer();
      assert.notEqual(keyer.identity('SAMEVALUE'), keyer.file('SAMEVALUE'));
    } finally {
      resetPolicyState();
    }
  });

  // ---------- PR-7 fix round 5 ----------

  // A file with two pages, each with one image, answered for `fileKey`.
  const twoPageDocument = (version = '1') => ({ version, lastModified: '2026-12-01T10:00:00Z', document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '1:1', type: 'CANVAS', name: 'Page One', children: [{ id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'img-hero' }] }] },
    { id: '3:1', type: 'CANVAS', name: 'Page Two', children: [{ id: '4:1', type: 'RECTANGLE', name: 'Cover', fills: [{ type: 'IMAGE', imageRef: 'img-cover' }] }] },
  ] } });
  const twoPageAnswers = (fileKey, version = () => '1') => (endpoint) => {
    if (!endpoint.startsWith(`/v1/files/${fileKey}`)) return null;
    if (endpoint.startsWith(`/v1/files/${fileKey}/meta`)) {
      return apiResponse(200, { file: { name: 'F', version: version(), last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (endpoint.startsWith(`/v1/files/${fileKey}/images`)) {
      return apiResponse(200, { meta: { images: { 'img-hero': 'https://cdn.figma.test/hero.png', 'img-cover': 'https://cdn.figma.test/cover.png' } } });
    }
    return apiResponse(200, twoPageDocument(version()));
  };
  const storedRowOf = (projectId) => {
    const project = storeInstance.data.projects.find(item => item.id === projectId);
    return project && project.figmaSession && Array.isArray(project.figmaSession.trackedFiles)
      ? project.figmaSession.trackedFiles[0]
      : null;
  };
  const readSucceeded = (projectId) => waitFor(() => {
    const row = storedRowOf(projectId);
    return !!(row && row.fileFetchStatus === 'success');
  });

  const REFUSED_VERSION_NOTE = "Crate couldn't check this file's version. Use Scan Now to read it.";
  const workspaceEntryOf = async (projectId) => {
    const workspace = await callIpcRaw('projects:get-asset-workspace', projectId);
    return workspace && workspace.trackedFigmaFiles ? workspace.trackedFigmaFiles[0] || null : null;
  };
  const workspaceStatusOf = async (projectId) => {
    const workspace = await callIpcRaw('projects:get-asset-workspace', projectId);
    return workspace && workspace.trackedFigmaFiles && workspace.trackedFigmaFiles[0]
      ? workspace.trackedFigmaFiles[0].figmaScanStatus
      : null;
  };

  schedulerTest('Round 5 item 1 / 5b: a refused version check at connect is an informational note on its own file; healthy projects keep /meta; a real read failure stays blocked; packaging still reads first', { timeout: 90000 }, async () => {
    for (const status of [404, 403]) {
      let deadKey = null;
      await withRealParserProject(`PR-7 r5 healthy ${status}`, {
        respond: (endpoint) => {
          if (endpoint === '/v1/me') return apiResponse(200, { id: 'r5-dead-link-user' });
          if (deadKey && endpoint.startsWith(`/v1/files/${deadKey}`)) return apiResponse(status, {});
          return null;
        },
      }, async ({ projectId: healthyId, key: healthyKey, requests, api }) => {
        const dead = await createSyntheticFigmaScanProject(`PR-7 r5 dead ${status}`, 'entire-file');
        deadKey = dead.fileKey;
        await callIpcRaw('projects:pause', dead.projectId);
        await callIpcRaw('projects:start-watching', healthyId);
        const healthyToken = metadataTestHooks.getActiveWatchingActivationToken(healthyId);
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r5-dead-link-user'));
        requests.length = 0;
        try {
          assert.equal((await callIpcRaw('figma:connect', 'figd_r5-dead-link-token')).success, true);
          assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
          assert.ok(apiOnly(requests).includes(`/v1/files/${deadKey}/meta`), 'the dead file was checked');
          assert.deepEqual(tier1For(requests, deadKey), [], 'no tier 1 for the dead file, and no automatic read');
          assert.equal((await callIpcRaw('figma:status')).metaScopeMissing, false, `${status}: the token is not judged by one file`);
          // The file's own row: the approved note, informational, not blocked.
          let deadRow = storedRowOf(dead.projectId);
          assert.equal(deadRow.warning, REFUSED_VERSION_NOTE);
          assert.equal(deadRow.failureCategory, 'figma-changed', 'the informational "Use Scan Now" path');
          assert.notEqual(deadRow.fileFetchStatus, 'failed');
          assert.equal(await workspaceStatusOf(dead.projectId), 'waiting', 'its badge is not Blocked');
          // Round 5c: one fixed value tells the renderer this case, and
          // nothing private travels with it.
          const deadEntry = await workspaceEntryOf(dead.projectId);
          assert.equal(deadEntry.figmaScanNote, 'version-not-checked');
          assert.deepEqual(Object.keys(deadEntry).sort(), ['displayName', 'figmaScanNote', 'figmaScanStatus', 'figmaSourceIdentity']);
          const deadEntryJson = JSON.stringify(deadEntry);
          assert.equal(deadEntryJson.includes(deadKey), false, 'no file key');
          assert.equal(deadEntryJson.includes(REFUSED_VERSION_NOTE), false, 'no note text');
          // The healthy project still uses /meta for its version checks.
          api.version = String(Number(api.version) + 1);
          requests.length = 0;
          await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(healthyId, healthyToken, 'timer'));
          assert.deepEqual(apiOnly(requests), [`/v1/files/${healthyKey}/meta`], `${status}: the healthy project keeps its tier 3 check`);
          // An ordinary waiting file carries no such field.
          const healthyEntry = await workspaceEntryOf(healthyId);
          assert.equal(healthyEntry.figmaScanStatus, 'waiting');
          assert.equal(Object.prototype.hasOwnProperty.call(healthyEntry, 'figmaScanNote'), false);
          // The packaging guard: a package scan reads the file first; the
          // read fails, so packaging stays blocked.
          requests.length = 0;
          const scan = await callIpcRaw('projects:pre-package-scan', dead.projectId);
          assert.ok(tier1For(requests, deadKey).length >= 1, 'the package scan tried to read the file');
          assert.ok(scan && scan.error, `${status}: the package scan fails closed`);
          assert.ok(metadataTestHooks.getFigmaPackageTransferBlockForTest(dead.projectId), 'packaging is blocked for this project');
          // That real read failure shows the usual blocked status.
          deadRow = storedRowOf(dead.projectId);
          assert.equal(deadRow.fileFetchStatus, 'failed');
          assert.notEqual(deadRow.warning, REFUSED_VERSION_NOTE);
          assert.equal(await workspaceStatusOf(dead.projectId), 'blocked');
          assert.equal(Object.prototype.hasOwnProperty.call(await workspaceEntryOf(dead.projectId), 'figmaScanNote'), false);
        } finally {
          await callIpcRaw('figma:disconnect');
          await callIpcRaw('projects:delete', dead.projectId);
        }
      });
    }
  });

  schedulerTest('Round 5b: after a refused version check, Scan Now is manual, honours a wait, and a failed read is blocked; a readable file is read before packaging', { timeout: 90000 }, async () => {
    let metaStatus = 404;
    let documentStatus = 404;
    await withRealParserProject('PR-7 r5b scan now', {
      respond: (endpoint, { key }) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r5b-scan-now-user' });
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(metaStatus, {});
        if (documentStatus !== 200 && endpoint.startsWith(`/v1/files/${key}`) && !endpoint.startsWith(`/v1/files/${key}/images`)) {
          return apiResponse(documentStatus, {});
        }
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      const identity = metadataTestHooks.getFigmaQuotaKeyer().identity('r5b-scan-now-user');
      metadataTestHooks.adoptFigmaIdentity(identity);
      // This project's first scan already ran, so starting to watch it
      // reads nothing on its own.
      learnPolicy({ readFiles: [key], firstScans: [[projectId, key]] });
      await callIpcRaw('projects:pause', projectId);
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r5b-token')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        assert.equal(storedRowOf(projectId).warning, REFUSED_VERSION_NOTE);
        await callIpcRaw('projects:start-watching', projectId);
        const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.deepEqual(tier1For(requests, key), [], 'nothing is read on its own');
        // During a real wait, Scan Now sends nothing.
        learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'manual');
        assert.deepEqual(apiOnly(requests), [], 'nothing during the wait');
        // After it, Scan Now reads; the read fails and the row is blocked.
        const cleared = JSON.parse(JSON.stringify(storeInstance.get('figmaQuotaRecords')));
        cleared.identities[identity].cooldowns = {};
        storeInstance.set('figmaQuotaRecords', cleared);
        // The wait is over: also drop the copy of it the project shows.
        const held = storeInstance.data.projects.find(item => item.id === projectId);
        if (held && held.figmaSession) delete held.figmaSession.rateLimitRetryAt;
        metadataTestHooks.simulateFigmaRestartForTest();
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'manual');
        assert.ok(tier1For(requests, key).length >= 1, 'Scan Now tried to read');
        assert.equal(storedRowOf(projectId).fileFetchStatus, 'failed');
        assert.notEqual(storedRowOf(projectId).warning, REFUSED_VERSION_NOTE);
        assert.equal(await workspaceStatusOf(projectId), 'blocked', 'a real read failure stays blocked');
        // A readable file whose /meta is refused is read before packaging.
        documentStatus = 200;
        metaStatus = 403;
        requests.length = 0;
        const scan = await callIpcRaw('projects:pre-package-scan', projectId);
        assert.ok(tier1For(requests, key).length >= 1, 'the package scan read the file');
        assert.equal(scan && scan.error ? scan.error : null, null, 'and, having read it, may package');
        assert.equal(metadataTestHooks.getFigmaPackageTransferBlockForTest(projectId), null);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  // ---------- Fix round 6: the note on WATCHED projects ----------
  // Bryant (option A): the note stays until a real read or a successful
  // version check replaces it; a refused version check never starts an
  // automatic tier 1 request; a successful reconnect clears the note.
  const fileRequestsFor = (requests, fileKey) => apiOnly(requests).filter(endpoint => endpoint.startsWith(`/v1/files/${fileKey}`));
  const metaCountFor = (requests, fileKey) => apiOnly(requests).filter(endpoint => endpoint === `/v1/files/${fileKey}/meta`).length;
  async function assertKeepsVersionNote(projectId, label) {
    const row = storedRowOf(projectId);
    const entry = await workspaceEntryOf(projectId);
    const seen = JSON.stringify({
      warning: row && row.warning, failureCategory: row && row.failureCategory, fileFetchStatus: row && row.fileFetchStatus,
      readDeferredReason: row && row.readDeferredReason, status: entry && entry.figmaScanStatus, note: entry && entry.figmaScanNote,
    });
    assert.equal(row && row.warning, REFUSED_VERSION_NOTE, `${label}: the note stays: ${seen}`);
    assert.equal(row.failureCategory, 'figma-changed', `${label}: informational: ${seen}`);
    assert.notEqual(row.fileFetchStatus, 'failed', `${label}: not blocked: ${seen}`);
    assert.equal(entry && entry.figmaScanStatus, 'waiting', `${label}: not Ready, not Blocked: ${seen}`);
    assert.equal(entry.figmaScanNote, 'version-not-checked', `${label}: the badge field stays: ${seen}`);
  }

  // ---------- Fix round 7: the refusal is its own state ----------
  // Astra r7's hosted probes (#388), kept as regressions of the fixed
  // behaviour: a wait shows on top of the refusal and does not end it, and a
  // reconnect decides each file by its own check.
  const astraUserId = 'synthetic-astra-r7';
  const connectAstra = async () => {
    const result = await callIpcRaw('figma:connect', 'figd_synthetic_astra_r7');
    assert.equal(result.success, true);
    assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
  };
  for (const plan of ['unknown', 'pro']) {
    schedulerTest(`Round 7 item 1 (Astra r7 A1, ${plan}): after Retry-After expires a refused version stays unverified`, { timeout: 60000 }, async () => {
      let status = 200;
      await withRealParserProject(`PR-7 r7 A1 ${plan}`, {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (endpoint === `/v1/files/${key}/meta` && status === 429) {
            const headers = { 'Retry-After': '30' };
            if (plan === 'pro') {
              headers['X-Figma-Plan-Tier'] = 'pro';
              headers['X-Figma-Rate-Limit-Type'] = 'high';
            }
            return apiResponse(429, {}, headers);
          }
          if (status === 404 && endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
          return null;
        },
      }, async ({ projectId, activationToken, key, requests, scheduler }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
        try {
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
          assert.ok(await waitFor(async () => (await workspaceStatusOf(projectId)) === 'ready'));
          await callIpcRaw('projects:pause', projectId);
          status = 404;
          await connectAstra();
          await assertKeepsVersionNote(projectId, 'paused after the refused connect check');
          await callIpcRaw('projects:start-watching', projectId);
          const active = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          const poll = () => metadataTestHooks.runFigmaPollWithTrigger(projectId, active, 'timer');
          // Registration follows the first poll and its commit.
          assert.ok(await waitFor(() => scheduler.has(projectId)));
          await assertKeepsVersionNote(projectId, 'after Start Watching');
          requests.length = 0;
          status = 429;
          const limited = await poll();
          assert.ok(limited && metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
          assert.equal(metadataTestHooks.getFigmaTier1Mode(key), plan === 'pro' ? 'open' : 'unknown');
          // The wait shows on top; the refusal stays underneath.
          assert.equal(storedRowOf(projectId).versionCheckRefused, true, 'the refusal survives the wait');
          status = 404;
          requests.length = 0;
          assert.equal((await poll()).rateLimited, true, 'the genuine wait holds');
          assert.deepEqual(requests, [], 'nothing was sent during the wait');
          await atLaterTime(20 * 60_000, poll);
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], 'no depth=1 and no read after the wait');
          await assertKeepsVersionNote(projectId, 'still refused after the wait ended');
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    });
  }

  schedulerTest('Round 7 item 2 (Astra r7 A2): a later sibling refusal cannot discard a successful reconnect check', { timeout: 60000 }, async () => {
    const sibling = 'ASTRAR7SECOND';
    let restored = false;
    await withRealParserProject('PR-7 r7 A2', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${sibling}/meta` ||
            (!restored && endpoint === `/v1/files/${key}/meta`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [key, sibling].map(fileKey => ({ key: fileKey }));
      project.figmaSession = null;
      roundTripFakeStore();
      const row = fileKey => storeInstance.data.projects.find(item => item.id === projectId)
        .figmaSession.trackedFiles.find(item => item.key === fileKey);
      try {
        await connectAstra();
        assert.equal(row(key).warning, REFUSED_VERSION_NOTE);
        restored = true;
        requests.length = 0;
        await connectAstra();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.equal(row(sibling).warning, REFUSED_VERSION_NOTE);
        assert.equal(row(sibling).versionCheckRefused, true);
        assert.notEqual(row(key).warning, REFUSED_VERSION_NOTE, 'the first file answered 200');
        assert.equal(row(key).versionCheckRefused, undefined, 'its refusal is cleared');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 7 (Neon r7 N7-01): with a token known to lack /meta, a refused file gets no request at all, even once it is open', { timeout: 60000 }, async () => {
    await withRealParserProject('PR-7 r7 no meta', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r7-no-meta-user' });
        if (endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r7-no-meta-user'));
      await callIpcRaw('projects:pause', projectId);
      try {
        await connectAstra();
        await assertKeepsVersionNote(projectId, 'after the refused connect check');
        // The file is now known to be open, and the token known to lack
        // /meta: a poll of an open file is not held, so the version source
        // would be depth=1.
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
        metadataTestHooks.updateFigmaRequestState({ noMetaAt: Date.now() });
        assert.equal((await callIpcRaw('figma:status')).metaScopeMissing, true);
        requests.length = 0;
        await callIpcRaw('projects:start-watching', projectId);
        assert.ok(await waitFor(() => scheduler.has(projectId)), 'the first poll ran');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.deepEqual(fileRequestsFor(requests, key), [], `nothing for the refused file: ${JSON.stringify(requests)}`);
        await assertKeepsVersionNote(projectId, 'after the initial poll');
        const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        await atLaterTime(10 * 60_000, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
        assert.deepEqual(fileRequestsFor(requests, key), [], 'nor on a timer poll');
        await assertKeepsVersionNote(projectId, 'after a timer poll');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 7 (Neon r7 N7-02): a session rebuild keeps a file\'s own warning (a wait) on top of its refusal; the note comes back when the wait ends', { timeout: 60000 }, async () => {
    let status = 200;
    await withRealParserProject('PR-7 r7 rebuild during a wait', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r7-rebuild-user' });
        if (endpoint === `/v1/files/${key}/meta` && status === 429) return apiResponse(429, {}, { 'Retry-After': '30' });
        if (status === 404 && endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, activationToken, key, requests, scheduler }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r7-rebuild-user'));
      try {
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.ok(await waitFor(async () => (await workspaceStatusOf(projectId)) === 'ready'));
        await callIpcRaw('projects:pause', projectId);
        status = 404;
        await connectAstra();
        await callIpcRaw('projects:start-watching', projectId);
        assert.ok(await waitFor(() => scheduler.has(projectId)));
        const first = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        status = 429;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, first, 'timer');
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now(), 'a real wait');
        // Pause and start again during the wait: the session is rebuilt.
        status = 404;
        await callIpcRaw('projects:pause', projectId);
        requests.length = 0;
        await callIpcRaw('projects:start-watching', projectId);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.deepEqual(fileRequestsFor(requests, key), [], 'nothing is sent for the file during the wait');
        const row = storedRowOf(projectId);
        const seen = JSON.stringify({ warning: row && row.warning, failureCategory: row && row.failureCategory, refused: row && row.versionCheckRefused });
        assert.equal(row.failureCategory, 'rate-limited', `the wait stays on top: ${seen}`);
        assert.notEqual(row.warning, REFUSED_VERSION_NOTE, `the note does not cover the wait: ${seen}`);
        assert.equal(row.versionCheckRefused, true, `the refusal is kept underneath: ${seen}`);
        const entry = await workspaceEntryOf(projectId);
        assert.equal(entry.figmaScanStatus, 'blocked');
        assert.equal(Object.prototype.hasOwnProperty.call(entry, 'figmaScanNote'), false, 'no badge field during the wait');
        // After the wait, the version check is refused again: the note is back.
        const second = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        await atLaterTime(20 * 60_000, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, second, 'timer'));
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], 'one version check, no depth=1, no read');
        await assertKeepsVersionNote(projectId, 'after the wait');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  // ---------- Structural round: one admission rule; results kept ----------
  async function pauseWithLinksR8(projectId, keys, scopeMode) {
    await callIpcRaw('projects:pause', projectId);
    const project = storeInstance.data.projects.find(item => item.id === projectId);
    project.figmaScopeMode = scopeMode;
    project.figmaTrackedFiles = keys.map(key => ({
      key,
      requestedPageId: scopeMode === 'current-page' ? '1:1' : null,
    }));
    project.figmaSession = null;
    roundTripFakeStore();
    metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
  }

  for (const scope of ['entire-file', 'current-page']) {
    schedulerTest(`Structural round (Astra r8 A1): a refused open file gets only metadata on a direct reconnect (${scope})`, { timeout: 60000 }, async () => {
      await withRealParserProject('R8 noted open file', {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
          return null;
        },
      }, async ({ key, projectId, requests }) => {
        await pauseWithLinksR8(projectId, [key], scope);
        try {
          await connectAstra();
          assert.equal(storedRowOf(projectId).versionCheckRefused, true);
          // The synthetic record represents a prior genuine Pro/high 429 whose wait ended.
          learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
          assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
          requests.length = 0;
          await connectAstra();
          const entry = await workspaceEntryOf(projectId);
          assert.deepEqual({
            requests: fileRequestsFor(requests, key),
            refusal: storedRowOf(projectId).versionCheckRefused,
            badge: entry.figmaScanNote,
          }, {
            requests: [`/v1/files/${key}/meta`],
            refusal: true,
            badge: 'version-not-checked',
          });
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    });
  }

  schedulerTest('Structural round (Astra r8 A2): a sibling 429 preserves a completed reconnect result', { timeout: 60000 }, async () => {
    const sibling = 'R8SIBLING';
    let restored = false;
    await withRealParserProject('R8 partial reconnect', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (!restored && endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
        if (endpoint === `/v1/files/${sibling}/meta`) return apiResponse(429, {}, { 'Retry-After': '30' });
        return null;
      },
    }, async ({ key, projectId, requests }) => {
      await pauseWithLinksR8(projectId, [key, sibling], 'entire-file');
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        restored = true;
        requests.length = 0;
        await connectAstra();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
        assert.equal((await workspaceEntryOf(projectId)).figmaScanStatus, 'blocked');
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined, 'the first file answered 200');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Structural round (Astra r8 A3): a paused Current Page note returns when its wait expires', { timeout: 60000 }, async () => {
    let status = 404;
    await withRealParserProject('R8 paused expiry', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(status, {}, status === 429 ? { 'Retry-After': '30' } : {});
        return null;
      },
    }, async ({ key, projectId, requests }) => {
      await pauseWithLinksR8(projectId, [key], 'current-page');
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        status = 429;
        await connectAstra();
        assert.equal((await workspaceEntryOf(projectId)).figmaScanStatus, 'blocked');
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
        requests.length = 0;
        await atLaterTime(20 * 60_000, async () => {
          assert.equal(metadataTestHooks.getFigmaRateLimitRetryAt(projectId), 0);
          const entry = await workspaceEntryOf(projectId);
          assert.deepEqual(fileRequestsFor(requests, key), []);
          assert.equal(entry.figmaScanNote, 'version-not-checked');
          assert.equal(entry.figmaScanStatus, 'waiting');
        });
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Structural round (Sol r8 S1): reconnect checks an open refused Current Page file with metadata only', { timeout: 60000 }, async () => {
    let metaStatus = 404;
    await withRealParserProject('Sol R8 noted page reconnect', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}/meta` && metaStatus === 404) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaScopeMode = 'current-page';
      project.figmaTrackedFiles = [{ key, requestedPageId: '1:1' }];
      project.figmaSession = null;
      roundTripFakeStore();
      try {
        await connectAstra();
        await assertKeepsVersionNote(projectId, 'the unknown file was refused');
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
        requests.length = 0;
        await connectAstra();
        const row = storedRowOf(projectId);
        assert.deepEqual({
          requests: fileRequestsFor(requests, key),
          refusal: row.versionCheckRefused,
          warning: row.warning,
        }, {
          requests: [`/v1/files/${key}/meta`],
          refusal: true,
          warning: REFUSED_VERSION_NOTE,
        });
        metaStatus = 200;
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Structural round (Sol r8 S2): a first-read sibling grants no Tier 1 fallback to a capped file', { timeout: 60000 }, async () => {
    const capped = 'SOLR8CAPPED';
    await withRealParserProject('Sol R8 mixed initial poll', {
      respond(endpoint) {
        if (endpoint === `/v1/files/${capped}/meta`) return apiResponse(403, {});
        if (endpoint === `/v1/files/${capped}?depth=1`) {
          return apiResponse(200, { name: 'Capped file', version: '7', lastModified: '2026-12-01T10:00:00Z' });
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key }, { key: capped }];
      project.figmaSession = null;
      roundTripFakeStore();
      learnPolicy({ plans: { [capped]: 'starter' }, files: { [capped]: 6 } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(capped), 'capped');
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.ok(fileRequestsFor(requests, key).includes(`/v1/files/${key}`), 'the eligible first read runs');
      assert.deepEqual(fileRequestsFor(requests, capped), [`/v1/files/${capped}/meta`]);
    });
  });

  schedulerTest('Structural round (Sol r8 S3): an open timer metadata fallback leaves the Tier 1 reserve', { timeout: 60000 }, async () => {
    await withRealParserProject('Sol R8 fallback reserve', {
      respond(endpoint, { key }) {
        // Structural round completion: the token itself is accepted.  When
        // every tracked version check answers 403, the poll asks /me once
        // whether the token was rejected (unchanged rule); without an answer
        // here the harness's default 404 made it stop polling the project.
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r8-s3-user' });
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(403, {});
        return null;
      },
    }, async ({ projectId, activationToken, key, requests, scheduler }) => {
      // The same identity before and after the poll's own /me, so the
      // charged bucket is the one the poll uses.
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r8-s3-user'));
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
      // The reserve gates tier 1 only: a version check is charged to tiers
      // 3 and 2, never to tier 1.
      assert.deepEqual(metadataTestHooks.getFigmaPollVersionCost(projectId).costs.map(cost => cost.tier).sort(), [2, 3]);
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
      scheduler.charge(1, scheduler.capacity(1, 'pro') - reserve, 'pro');
      scheduler.register(projectId, activationToken);
      try {
        scheduler.fire();
        const pollEnded = () => {
          const entry = scheduler.entry(projectId);
          return !!(entry && entry.running === false && requests.includes(`/v1/files/${key}/meta`));
        };
        assert.ok(await waitFor(pollEnded, 5000), `the scheduler admitted a metadata poll: ${JSON.stringify(apiOnly(requests))}`);
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], '/meta only; no depth=1 at the reserve');
        assert.ok(scheduler.has(projectId), 'the project keeps polling');
        assert.ok(scheduler.available(1, 'pro') >= reserve, 'the tier 1 reserve is intact');
      } finally {
        scheduler.unregister(projectId);
      }
    });
  });

  schedulerTest('Structural round (Sol r8 S4): a sibling 429 preserves the earlier reconnect 200 and the wait', { timeout: 60000 }, async () => {
    const sibling = 'SOLR8THROTTLED';
    let restored = false;
    await withRealParserProject('Sol R8 reconnect partial wait', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (!restored && endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
        if (endpoint === `/v1/files/${sibling}/meta`) {
          return apiResponse(429, {}, { 'Retry-After': '120' });
        }
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key }, { key: sibling }];
      project.figmaSession = null;
      roundTripFakeStore();
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        restored = true;
        requests.length = 0;
        await connectAstra();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now(), 'the wait is still in force');
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined, 'this file answered 200 before the wait');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });


  // Structural round (R7-02 survived on #391): the poll and the decider
  // select refused files by the field, never by the row's displayed text.
  schedulerTest('Structural round (R7-02): a refusal is the field, not the displayed text, in both directions', { timeout: 60000 }, async () => {
    await withRealParserProject('PR-7 r8 field not text', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r8-field-user' });
        if (endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r8-field-user'));
      // This project's first scan already ran: nothing is read on its own.
      learnPolicy({ readFiles: [key], firstScans: [[projectId, key]] });
      await callIpcRaw('projects:pause', projectId);
      try {
        await connectAstra();
        await callIpcRaw('projects:start-watching', projectId);
        const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        await assertKeepsVersionNote(projectId, 'setup');
        const setRow = (fields) => {
          const row = storeInstance.data.projects.find(item => item.id === projectId).figmaSession.trackedFiles[0];
          for (const [field, value] of Object.entries(fields)) {
            if (value === undefined) delete row[field];
            else row[field] = value;
          }
          roundTripFakeStore();
        };
        const deferral = 'Use Scan Now in Settings to read this Figma file.';
        // (1) The field with another text on the row: still refused.
        setRow({ warning: deferral, versionCheckRefused: true });
        requests.length = 0;
        await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        await assertKeepsVersionNote(projectId, 'the field, whatever the row showed');
        // (2) The note's text without the field: not refused, so the poll
        // reports the file's ordinary state.
        setRow({ versionCheckRefused: undefined });
        assert.equal(storedRowOf(projectId).warning, REFUSED_VERSION_NOTE, 'setup: the text alone');
        requests.length = 0;
        await atLaterTime(20 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        const row = storedRowOf(projectId);
        assert.equal(row.warning, deferral, `the text alone is not a refusal: ${JSON.stringify({ warning: row.warning })}`);
        assert.equal(Object.prototype.hasOwnProperty.call(await workspaceEntryOf(projectId), 'figmaScanNote'), false);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  // ---------- Round 9: every background send is decided when it is sent ----------
  // Bryant (2026-12-03): the live wait before every background or automatic
  // request; the actual candidate's own tier 1 admission; the atomic take of
  // one tier 1 token above the user reserve, charged once; answered results
  // kept; Start Watching again is background work; a dead link stays its own
  // file's.  The hosted r9 probes (#393) are kept as regressions of the fixed
  // behaviour; the two controls stay as they were.
  //
  // Waits by turns of the event loop, never by the clock, so a test can
  // freeze Date.now (and so the token buckets).  Bounded by `turns`.
  async function waitTurns(predicate, turns = 100000) {
    for (let turn = 0; turn < turns; turn += 1) {
      if (await predicate()) return true;
      await new Promise(resolve => setImmediate(resolve));
    }
    return !!(await predicate());
  }
  async function withFrozenClock(work, offsetMs = 0) {
    const realNow = Date.now;
    const frozen = realNow() + offsetMs;
    Date.now = () => frozen;
    try {
      return await work();
    } finally {
      Date.now = realNow;
    }
  }
  const storedRowFor = (projectId, fileKey) => {
    const project = storeInstance.data.projects.find(item => item.id === projectId);
    const rows = project && project.figmaSession && Array.isArray(project.figmaSession.trackedFiles)
      ? project.figmaSession.trackedFiles
      : [];
    return rows.find(row => row && row.key === fileKey) || null;
  };
  function setLocatorR9(projectId, locator, mode = 'entire-file') {
    const project = storeInstance.data.projects.find(item => item.id === projectId);
    project.figmaScopeMode = mode;
    project.figmaTrackedFiles = [locator];
    project.figmaSession = null;
    roundTripFakeStore();
  }
  // Exactly one tier 1 token above the user reserve (the clock must be frozen
  // for the count to stay exact).
  function leaveOneAboveReserve(scheduler, plan = 'pro') {
    const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
    scheduler.charge(1, scheduler.available(1, plan) - reserve - 1, plan);
    assert.equal(scheduler.available(1, plan), reserve + 1, 'setup: one spendable token above the reserve');
    return reserve;
  }

  schedulerTest('Round 9 (Astra R9 control): overlapping checks for one key keep refused and open callers distinct', { timeout: 30000 }, async () => {
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    let metaCalls = 0;
    await withRealParserProject('Astra R9 shared key', {
      async respond(endpoint, { key }) {
        if (endpoint === `/v1/files/${key}/meta`) {
          metaCalls++;
          await blocked;
          return apiResponse(404, {});
        }
        return null;
      },
    }, async ({ key, requests }) => {
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const check = refused => metadataTestHooks.preflightTrackedFigmaLocator({ key }, 'entire-file', { connectCheck: true, refused });
      // Establish the order, then wait until both callers own a validation.
      // This condition also becomes true when the two join a single validation.
      const first = check(false);
      let second;
      try {
        assert.ok(await waitFor(() => metaCalls === 1));
        second = check(true);
        assert.ok(await waitFor(() => metadataTestHooks.figmaLinkValidationRefsForTest() === 2));
        release();
        const [open, refused] = await Promise.all([first, second]);
        assert.equal(open.success, true);
        assert.equal(refused.error, 'figma_file_unavailable');
        assert.equal(metaCalls, 2);
        assert.deepEqual(tier1For(requests, key), [`/v1/files/${key}?depth=1`]);
      } finally {
        release();
        await Promise.allSettled([first, second]);
      }
    });
  });

  schedulerTest('Round 9 (Astra R9): a reconnect rechecks a newly learned wait before sending its depth fallback', { timeout: 30000 }, async () => {
    let armed = false;
    await withRealParserProject('Astra R9 wait before fallback', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (armed && endpoint === `/v1/files/${key}/meta`) {
          // A different project just got a genuine 429 on the same plan.
          metadataTestHooks.handleFigmaApiRequest({ tier: 3, fileKey: 'ASTRAR9PEER', status: 429,
            planTier: 'pro', rateLimitType: 'high', retryAfterMs: 120000 });
          return apiResponse(404, {});
        }
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      await pauseWithLinksR8(projectId, [key], 'entire-file');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      requests.length = 0;
      armed = true;
      try {
        await connectAstra();
        assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil(key) > Date.now());
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 9 (Astra R9): an alternate candidate under a real plan wait receives no discovery requests', { timeout: 30000 }, async () => {
    const alternate = 'ASTRAR9WAIT';
    await withRealParserProject('Astra R9 alternate wait', {}, async ({ projectId, activationToken, key, requests }) => {
      setLocatorR9(projectId, { key, candidateKeys: [key, alternate] });
      metadataTestHooks.handleFigmaApiRequest({
        fileKey: alternate, tier: 3, status: 429, planTier: 'pro', rateLimitType: 'high', retryAfterMs: 120000,
      });
      assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil(alternate) > Date.now());
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
      assert.deepEqual(fileRequestsFor(requests, alternate), [], 'Retry-After also holds metadata for the waiting candidate');
    });
  });

  schedulerTest('Round 9 (Astra R9 A2): first-scan consent cannot read a capped alternate candidate', { timeout: 30000 }, async () => {
    const alternate = 'ASTRAR9CAPPED';
    await withRealParserProject('Astra R9 alternate consent', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}`) return apiResponse(404, {});
        return answerFor(alternate)(endpoint);
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      setLocatorR9(projectId, { key, candidateKeys: [key, alternate] });
      learnPolicy({ plans: { [alternate]: 'starter' }, files: { [alternate]: 6 } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(alternate), 'capped');
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.ok(requests.includes(`/v1/files/${key}`), 'the primary actually attempted its eligible first read');
      assert.deepEqual(fileRequestsFor(requests, alternate), [`/v1/files/${alternate}/meta`], 'the capped candidate only checks its version');
    });
  });

  schedulerTest('Round 9 (Astra R9): a Current Page node reconnect keeps one Tier 1 request in reserve', { timeout: 30000 }, async () => {
    await withRealParserProject('Astra R9 node reserve', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint.startsWith(`/v1/files/${key}?ids=`)) return apiResponse(200, figmaDocumentPayload());
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key], 'current-page');
      setLocatorR9(projectId, { key, requestedNodeId: '2:1' }, 'current-page');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
      scheduler.charge(1, scheduler.capacity(1, 'pro') - reserve - 1, 'pro');
      requests.length = 0;
      try {
        await connectAstra();
        assert.ok(fileRequestsFor(requests, key).length >= 1, 'the background check ran');
        assert.ok(tier1For(requests, key).length <= 1, JSON.stringify(fileRequestsFor(requests, key)));
        assert.ok(scheduler.available(1, 'pro') >= reserve, 'the user can still spend the reserve');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 9 (Astra R9): concurrent reconnect checks share the last available fallback', { timeout: 30000 }, async () => {
    let release;
    const pendingMeta = new Promise(resolve => { release = resolve; });
    let secondKey;
    let started = 0;
    await withRealParserProject('Astra R9 first reserve project', {
      async respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if ([key, secondKey].some(candidate => endpoint === `/v1/files/${candidate}/meta`)) {
          started++;
          await pendingMeta;
          return apiResponse(404, {});
        }
        if (endpoint === `/v1/files/${secondKey}?depth=1`) return apiResponse(200, figmaDocumentPayload());
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key], 'entire-file');
      const other = await createSyntheticFigmaScanProject('Astra R9 second reserve project', 'entire-file');
      secondKey = other.fileKey;
      await pauseWithLinksR8(other.projectId, [secondKey], 'entire-file');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro', [secondKey]: 'pro' } });
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
      scheduler.charge(1, scheduler.capacity(1, 'pro') - reserve - 1, 'pro');
      requests.length = 0;
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_synthetic_r9')).success, true);
        assert.ok(await waitFor(() => started === 2), 'both lightweight checks reached the mocked API');
        release();
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        const fallbacks = [...tier1For(requests, key), ...tier1For(requests, secondKey)];
        assert.ok(fallbacks.length <= 1, JSON.stringify(fallbacks));
        assert.ok(scheduler.available(1, 'pro') >= reserve);
      } finally {
        release();
        await callIpcRaw('figma:disconnect');
        await callIpcRaw('projects:delete', other.projectId);
      }
    });
  });

  schedulerTest('Round 9 (Astra R9 A4): a timer keeps its earlier metadata success when a sibling waits and the user pauses', { timeout: 60000 }, async () => {
    const sibling = 'ASTRAR9SIBLING';
    let recovered = false;
    await withRealParserProject('Astra R9 timer partial result', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (!recovered && endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
        if (recovered && endpoint === `/v1/files/${sibling}/meta`) return apiResponse(429, {}, { 'Retry-After': '120' });
        return answerFor(sibling)(endpoint);
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key, sibling], 'entire-file');
      learnPolicy({ readFiles: [key, sibling], firstScans: [[projectId, key], [projectId, sibling]] });
      try {
        await connectAstra();
        await callIpcRaw('projects:start-watching', projectId);
        assert.ok(await waitFor(() => scheduler.has(projectId)));
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        recovered = true;
        requests.length = 0;
        const activation = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activation, 'timer');
        assert.deepEqual(apiOnly(requests), [`/v1/files/${key}/meta`, `/v1/files/${sibling}/meta`]);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
        await callIpcRaw('projects:pause', projectId);
        await atLaterTime(10 * MINUTE, async () => {
          assert.notEqual((await workspaceEntryOf(projectId)).figmaScanNote, 'version-not-checked', 'the successful check cleared the note');
        });
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 9 (Sol R9): reconnect leaves the Tier 1 reserve after a Current Page depth check', { timeout: 20000 }, async () => {
    await withRealParserProject('Sol R9 node link reserve', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key + '?ids=2%3A1') return apiResponse(200, figmaDocumentPayload());
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key], 'current-page');
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key, requestedNodeId: '2:1' }];
      roundTripFakeStore();
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
      try {
        await withFrozenClock(async () => {
          const reserve = leaveOneAboveReserve(scheduler);
          requests.length = 0;
          await metadataTestHooks.startFigmaConnectPreflights().settled;
          assert.ok(tier1For(requests, key).length <= 1, JSON.stringify(fileRequestsFor(requests, key)));
          assert.ok(scheduler.available(1, 'pro') >= reserve, 'reconnect leaves the Tier 1 reserve');
        });
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 9 (Sol R9): two reconnect workers share the same plan headroom', { timeout: 20000 }, async () => {
    const otherKey = 'SOLR9CONCURRENTPRO';
    let blockedMetadata = 0;
    let releaseMetadata;
    const bothMetadata = new Promise(resolve => { releaseMetadata = resolve; });
    await withRealParserProject('Sol R9 reconnect reserve A', {
      async respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key + '/meta' || endpoint === '/v1/files/' + otherKey + '/meta') {
          blockedMetadata += 1;
          await bothMetadata;
          return apiResponse(404, {});
        }
        if (endpoint === '/v1/files/' + otherKey + '?depth=1') {
          return apiResponse(200, twoPageDocument());
        }
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key], 'entire-file');
      const second = await createSyntheticFigmaScanProject('Sol R9 reconnect reserve B', 'entire-file');
      await pauseWithLinksR8(second.projectId, [otherKey], 'entire-file');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro', [otherKey]: 'pro' } });
      try {
        await withFrozenClock(async () => {
          const reserve = leaveOneAboveReserve(scheduler);
          requests.length = 0;
          const run = metadataTestHooks.startFigmaConnectPreflights();
          // Round 9: both workers run at once (three at most); the two
          // metadata requests are released together once both are in flight,
          // or after a bounded number of turns if they ever ran one by one.
          await waitTurns(() => blockedMetadata === 2);
          releaseMetadata();
          await run.settled;
          const relevant = fileRequestsFor(requests, key).concat(fileRequestsFor(requests, otherKey));
          assert.equal(blockedMetadata, 2);
          assert.ok(relevant.includes('/v1/files/' + key + '/meta'));
          assert.ok(relevant.includes('/v1/files/' + otherKey + '/meta'));
          assert.ok(relevant.filter(endpoint => endpoint.includes('?depth=1')).length <= 1, JSON.stringify(relevant));
          assert.ok(scheduler.available(1, 'pro') >= reserve, 'the two workers leave the shared reserve');
        });
      } finally {
        releaseMetadata();
        await callIpcRaw('figma:disconnect');
        await callIpcRaw('projects:delete', second.projectId);
      }
    });
  });

  for (const intervening of ['reserve-spent', 'active-wait']) {
    schedulerTest('Round 9 (Sol R9): timer checks live admission after /meta ' + intervening, { timeout: 20000 }, async () => {
      let timerPoll = false;
      await withRealParserProject('Sol R9 timer ' + intervening, {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (timerPoll && endpoint === '/v1/files/' + key + '/meta') {
            // Another same-plan request finishes while /meta is in flight.
            metadataTestHooks.handleFigmaApiRequest({
              tier: 1, fileKey: key,
              ...(intervening === 'active-wait'
                ? { status: 429, planTier: 'pro', rateLimitType: 'high', retryAfterMs: 120000 }
                : { status: 200 }),
            });
            return apiResponse(404, {});
          }
          return null;
        },
      }, async ({ projectId, activationToken, key, requests, scheduler }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        await withFrozenClock(async () => {
          leaveOneAboveReserve(scheduler);
          requests.length = 0;
          timerPoll = true;
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
          assert.deepEqual(fileRequestsFor(requests, key), ['/v1/files/' + key + '/meta']);
        });
      });
    });
  }

  schedulerTest('Round 9 (Sol R9 control): a refused reconnect cannot join a depth-enabled validation', { timeout: 20000 }, async () => {
    let signalFirst;
    let releaseFirst;
    let metaCalls = 0;
    const firstStarted = new Promise(resolve => { signalFirst = resolve; });
    const firstResponse = new Promise(resolve => { releaseFirst = resolve; });
    await withRealParserProject('Sol R9 reconnect validation isolation', {
      async respond(endpoint, { key }) {
        if (endpoint !== '/v1/files/' + key + '/meta') return null;
        metaCalls += 1;
        if (metaCalls === 1) {
          signalFirst();
          await firstResponse;
        }
        return apiResponse(404, {});
      },
    }, async ({ key, requests }) => {
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const preflight = metadataTestHooks.preflightTrackedFigmaLocator;
      const allowed = preflight({ key }, 'entire-file', { connectCheck: true });
      let refused;
      try {
        await firstStarted;
        refused = preflight({ key }, 'entire-file', { connectCheck: true, refused: true });
        const completedSeparately = await waitFor(() => metaCalls === 2, 2000);
        assert.ok(completedSeparately, 'the refused check sent its own metadata request while the first was held');
        assert.equal((await refused).error, 'figma_file_unavailable');
        assert.deepEqual(tier1For(requests, key), []);
      } finally {
        releaseFirst();
        await allowed;
        if (refused) await refused;
      }
      assert.deepEqual(tier1For(requests, key), ['/v1/files/' + key + '?depth=1']);
    });
  });

  // The gate itself: the check and the take are one synchronous step, so two
  // sends decided back to back (before either awaits) cannot both pass the
  // check and then both take.
  schedulerTest('Round 9: the dispatch gate checks and takes in one step; one token above the reserve admits one send', { timeout: 20000 }, async () => {
    await withRealParserProject('R9 gate boundary', {}, async ({ key, scheduler }) => {
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
      await withFrozenClock(async () => {
        const reserve = leaveOneAboveReserve(scheduler);
        const gate = metadataTestHooks.createFigmaBackgroundDispatchGate({ trigger: 'connect' });
        const decisions = await Promise.all([gate({ tier: 1, fileKey: key }), gate({ tier: 1, fileKey: key })]);
        assert.deepEqual(decisions, [{ allow: true, charged: true }, { allow: false, reason: 'reserve' }]);
        assert.equal(scheduler.available(1, 'pro'), reserve, 'one token taken; the reserve is intact');
        // A version check (tier 3) takes no tier 1 token.
        assert.deepEqual(gate({ tier: 3, fileKey: key }), { allow: true });
        assert.equal(scheduler.available(1, 'pro'), reserve);
        // A refused file's own candidate gets no tier 1 at all.
        const refusedGate = metadataTestHooks.createFigmaBackgroundDispatchGate({ trigger: 'connect', refusedKeys: [key] });
        scheduler.resetBudget();
        assert.deepEqual(refusedGate({ tier: 1, fileKey: key }), { allow: false, reason: 'version-refused' });
        // A wait learned now holds every request for the plan, tier 3 too.
        metadataTestHooks.handleFigmaApiRequest({ tier: 3, fileKey: 'R9GATEPEER', status: 429, planTier: 'pro', rateLimitType: 'high', retryAfterMs: 120000 });
        const waiting = gate({ tier: 3, fileKey: key });
        assert.equal(waiting.allow, false);
        assert.equal(waiting.reason, 'wait');
        assert.ok(waiting.until > Date.now());
      });
    });
  });

  // The acceptance case for the atomic take (plan, round 9): two reconnect
  // workers, a frozen clock and exactly one spendable token above the
  // reserve; the winning depth=1 is held in flight while the other worker
  // decides.  Exactly one depth=1 is sent, the other is refused before it is
  // sent (its own file's note), and the reserve is intact before and after
  // the winner's response (it is charged once).
  schedulerTest('Round 9: two reconnect workers, one token above the reserve and the winning depth=1 held in flight send one depth=1', { timeout: 30000 }, async () => {
    const otherKey = 'R9ATOMICOTHER';
    let metaCalls = 0;
    const depthStarted = [];
    let releaseMeta;
    let releaseDepth;
    const metaGate = new Promise(resolve => { releaseMeta = resolve; });
    const depthGate = new Promise(resolve => { releaseDepth = resolve; });
    await withRealParserProject('R9 atomic A', {
      async respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        for (const candidate of [key, otherKey]) {
          if (endpoint === `/v1/files/${candidate}/meta`) {
            metaCalls += 1;
            await metaGate;
            return apiResponse(404, {});
          }
          if (endpoint === `/v1/files/${candidate}?depth=1`) {
            depthStarted.push(candidate);
            await depthGate;
            return apiResponse(200, twoPageDocument());
          }
        }
        return null;
      },
    }, async ({ projectId, key, requests, scheduler }) => {
      await pauseWithLinksR8(projectId, [key], 'entire-file');
      const second = await createSyntheticFigmaScanProject('R9 atomic B', 'entire-file');
      await pauseWithLinksR8(second.projectId, [otherKey], 'entire-file');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro', [otherKey]: 'pro' } });
      const projectOf = { [key]: projectId, [otherKey]: second.projectId };
      try {
        await withFrozenClock(async () => {
          const reserve = leaveOneAboveReserve(scheduler);
          requests.length = 0;
          const run = metadataTestHooks.startFigmaConnectPreflights();
          assert.ok(await waitTurns(() => metaCalls === 2), 'both workers sent their version check');
          releaseMeta();
          // The winner's depth=1 is in flight and held; the other worker
          // finishes without sending one (its file's note is its end state).
          const loserOf = (winnerKey) => (winnerKey === key ? otherKey : key);
          const loserDone = () => {
            if (depthStarted.length !== 1) return false;
            const loserKey = loserOf(depthStarted[0]);
            const row = storedRowFor(projectOf[loserKey], loserKey);
            return !!(row && row.versionCheckRefused === true);
          };
          assert.ok(await waitTurns(loserDone),
            `one depth=1 in flight, the other worker done: ${JSON.stringify({ depthStarted, pending: run.pending })}`);
          const winner = depthStarted[0];
          const loser = loserOf(winner);
          assert.equal(depthStarted.length, 1, 'still one depth=1 sent');
          assert.equal(scheduler.available(1, 'pro'), reserve, 'the winner took the one token when it was sent; the reserve is intact');
          const loserRow = storedRowFor(projectOf[loser], loser);
          assert.equal(loserRow && loserRow.versionCheckRefused, true, 'the refused send is its own file\'s note');
          assert.equal(loserRow.warning, REFUSED_VERSION_NOTE);
          releaseDepth();
          await run.settled;
          assert.deepEqual({
            meta: [key, otherKey].map(candidate => metaCountFor(requests, candidate)),
            depth: apiOnly(requests).filter(endpoint => endpoint.endsWith('?depth=1')),
          }, {
            meta: [1, 1],
            depth: [`/v1/files/${winner}?depth=1`],
          });
          assert.equal(scheduler.available(1, 'pro'), reserve, 'the winner\'s response is not charged again');
          assert.notEqual(storedRowFor(projectOf[winner], winner) && storedRowFor(projectOf[winner], winner).versionCheckRefused, true,
            'the winner\'s check passed');
        });
      } finally {
        releaseMeta();
        releaseDepth();
        await callIpcRaw('figma:disconnect');
        await callIpcRaw('projects:delete', second.projectId);
      }
    });
  });

  // Plan item 2: the wait is read again right before EVERY send.  A 429 that
  // another operation learns while a timer runs stops the timer's next
  // /meta, a sibling's or an alternate candidate's.
  for (const shape of ['sibling', 'alternate']) {
    schedulerTest(`Round 9: a wait learned during a timer poll stops the next /meta (${shape})`, { timeout: 30000 }, async () => {
      const next = shape === 'sibling' ? 'R9NEXTSIBLING' : 'R9NEXTALTERNATE';
      let armed = false;
      await withRealParserProject(`R9 wait at dispatch ${shape}`, {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (armed && endpoint === `/v1/files/${key}/meta`) {
            // Another project's request just got a genuine 429 on this plan.
            metadataTestHooks.handleFigmaApiRequest({ tier: 3, fileKey: 'R9PEER', status: 429,
              planTier: 'pro', rateLimitType: 'high', retryAfterMs: 120000 });
            return null;
          }
          return answerFor(next)(endpoint);
        },
      }, async ({ projectId, activationToken, key, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
        if (shape === 'sibling') {
          const project = storeInstance.data.projects.find(item => item.id === projectId);
          project.figmaTrackedFiles = [{ key }, { key: next }];
          project.figmaSession = null;
          roundTripFakeStore();
        } else {
          setLocatorR9(projectId, { key, candidateKeys: [key, next] });
        }
        learnPolicy({ seat: 'high', plans: { [key]: 'pro', [next]: 'pro' } });
        assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil(next), 0, 'setup: no wait before the poll');
        requests.length = 0;
        armed = true;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], 'the request already in flight');
        assert.deepEqual(fileRequestsFor(requests, next), [], `nothing more is sent during the wait: ${JSON.stringify(apiOnly(requests))}`);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now(), 'the poll shows the wait');
      });
    });
  }

  // Edge case 1 (Sol S9-3, approved): only a project's genuine first scan of
  // a file reads without the reserve.  Start Watching again on a file this
  // project already read is background work: a changed open file waits for
  // the budget and leaves the reserve.  Scan Now still reads.
  schedulerTest('Round 9 (Sol S9-3, edge case 1): Start Watching again on a read, changed open file waits at the reserve; the first scan and Scan Now do not', { timeout: 60000 }, async () => {
    await withRealParserProject('R9 start watching again', {
      respond(endpoint) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        return null;
      },
    }, async ({ projectId, activationToken, key, requests, scheduler, api }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
      const onlyReserve = () => scheduler.charge(1, scheduler.available(1, 'pro') - reserve, 'pro');
      // (1) The project's genuine first scan reads, even with only the reserve left.
      await withFrozenClock(async () => {
        onlyReserve();
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.ok(tier1For(requests, key).includes(`/v1/files/${key}`), `the first scan reads: ${JSON.stringify(apiOnly(requests))}`);
      });
      assert.ok(await readSucceeded(projectId), 'the first scan completed');
      // (2) Start Watching again with the budget there: the changed file is read.
      api.version = '8';
      await withFrozenClock(async () => {
        scheduler.resetBudget();
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.ok(tier1For(requests, key).includes(`/v1/files/${key}`), `control: a changed file is read: ${JSON.stringify(apiOnly(requests))}`);
      }, 10 * MINUTE);
      // (3) Start Watching again with only the reserve left: it waits.
      api.version = '9';
      await withFrozenClock(async () => {
        onlyReserve();
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], 'the version check only; the read waits');
        assert.ok(scheduler.available(1, 'pro') >= reserve, 'the user reserve is intact');
        assert.ok(scheduler.available(2, 'pro') >= FIGMA_RATE_LIMITS.backgroundReserve[2], 'and its tier 2 reserve');
        // (4) Scan Now still reads at the reserve.
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.ok(tier1For(requests, key).includes(`/v1/files/${key}`), 'Scan Now reads');
      }, 20 * MINUTE);
    });
  });

  // Edge case 2 (approved): an open file whose link is deleted or no longer
  // shared (/meta and depth=1 both refuse it) is that file's own status; the
  // project keeps polling and its healthy sibling keeps its checks.  Round 10
  // (Bryant): that status is the persistent connection warning, on that file
  // only (as tests/figma-link-per-project.test.js :3088 records).
  const FIGMA_CONNECTION_WARNING_R10 = 'Figma is not connected. Reconnect in Settings. No Figma assets will be captured until the connection is restored.';
  for (const status of [404, 403]) {
    schedulerTest(`Round 9 (edge case 2, ${status}): a dead open link does not stop its healthy sibling's polling`, { timeout: 60000 }, async () => {
      const dead = `R9DEADLINK${status}`;
      let armed = false;
      await withRealParserProject(`R9 dead sibling ${status}`, {
        respond(endpoint) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (endpoint.startsWith(`/v1/files/${dead}`)) return armed ? apiResponse(status, {}) : answerFor(dead)(endpoint);
          return null;
        },
      }, async ({ projectId, key, requests, scheduler, api }) => {
        await pauseWithLinksR8(projectId, [key, dead], 'entire-file');
        learnPolicy({ seat: 'high', plans: { [key]: 'pro', [dead]: 'pro' } });
        assert.equal(metadataTestHooks.getFigmaTier1Mode(dead), 'open');
        try {
          await connectAstra();
          await callIpcRaw('projects:start-watching', projectId);
          assert.ok(await waitFor(() => scheduler.has(projectId)), 'setup: the project polls');
          // The second file is deleted (or unshared); then the app reconnects.
          armed = true;
          requests.length = 0;
          await connectAstra();
          assert.deepEqual(fileRequestsFor(requests, dead), [`/v1/files/${dead}/meta`, `/v1/files/${dead}?depth=1`],
            `the open file's check fell back to depth=1: ${JSON.stringify(apiOnly(requests))}`);
          assert.ok(scheduler.has(projectId), 'the project keeps polling');
          const deadRow = storedRowFor(projectId, dead);
          assert.equal(deadRow && deadRow.statusReason, 'figma-connection-invalid', `the dead file's own warning: ${JSON.stringify(deadRow)}`);
          assert.equal(deadRow.failureCategory, 'connection');
          assert.equal(deadRow.warning, FIGMA_CONNECTION_WARNING_R10);
          assert.notEqual(deadRow.versionCheckRefused, true, 'not the version note');
          const deadProject = storeInstance.data.projects.find(item => item.id === projectId);
          assert.match(deadProject.figmaSession.warnings.join(' '), /Reconnect in Settings/, 'the warning shows for the project');
          const healthyRow = storedRowFor(projectId, key);
          assert.notEqual(healthyRow && healthyRow.versionCheckRefused, true, 'the healthy file is not refused');
          assert.notEqual(healthyRow && healthyRow.statusReason, 'figma-connection-invalid', 'nor marked as disconnected');
          assert.notEqual(healthyRow && healthyRow.failureCategory, 'connection');
          // The healthy file keeps its version checks.
          api.version = String(Number(api.version) + 1);
          requests.length = 0;
          const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          assert.ok(fileRequestsFor(requests, key).includes(`/v1/files/${key}/meta`), `the healthy sibling is still checked: ${JSON.stringify(apiOnly(requests))}`);
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    });
  }

  schedulerTest('Round 6 (a) (Neon r6 B1a): a never-scanned watched project keeps the note through connect, its initial poll, a timer poll and a restart, with no tier 1 request', { timeout: 120000 }, async () => {
    for (const status of [404, 403]) {
      let metaOverride = null;
      await withRealParserProject(`PR-7 r6 never scanned ${status}`, {
        respond: (endpoint, { key }) => {
          if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-never-scanned-user' });
          if (metaOverride && endpoint === `/v1/files/${key}/meta`) return apiResponse(metaOverride, {});
          if (endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(status, {});
          return null;
        },
      }, async ({ projectId, key, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-never-scanned-user'));
        // Watching, never polled: its first scan has not run.
        assert.ok(metadataTestHooks.getActiveWatchingActivationToken(projectId));
        requests.length = 0;
        try {
          assert.equal((await callIpcRaw('figma:connect', 'figd_r6-never-scanned-token')).success, true);
          assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
          // The connect check, then the project's own initial poll.
          assert.ok(await waitFor(() => metaCountFor(requests, key) >= 2), `${status}: the initial poll ran: ${JSON.stringify(apiOnly(requests))}`);
          await new Promise(resolve => setTimeout(resolve, 300));
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`, `/v1/files/${key}/meta`],
            `${status}: only version checks; no depth=1 and no read`);
          assert.equal((await callIpcRaw('figma:status')).metaScopeMissing, false, `${status}: the token is not judged`);
          await assertKeepsVersionNote(projectId, `${status} after the initial poll`);
          // A timer poll.
          const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          requests.length = 0;
          await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], `${status}: the timer poll checks the version only`);
          await assertKeepsVersionNote(projectId, `${status} after a timer poll`);
          // A version check that does not answer (a server error) is not a
          // successful one: the note stays.
          metaOverride = 500;
          requests.length = 0;
          await atLaterTime(20 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          metaOverride = null;
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], `${status}: a server error sends nothing more`);
          await assertKeepsVersionNote(projectId, `${status} after a version check that did not answer`);
          // The watch starts again after a restart.
          roundTripFakeStore();
          requests.length = 0;
          await metadataTestHooks.simulateWatchRestartForTest(projectId);
          assert.ok(await waitFor(() => metaCountFor(requests, key) >= 1), `${status}: the restarted watch polled`);
          await new Promise(resolve => setTimeout(resolve, 300));
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], `${status}: no tier 1 after a restart`);
          await assertKeepsVersionNote(projectId, `${status} after a restart`);
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    }
  });

  schedulerTest('Round 6 (b) (Neon r6 B1b, Fable r6 P1): an already-scanned watched project keeps the note after its next polls, not Ready; a later successful version check clears it', { timeout: 120000 }, async () => {
    for (const status of [404, 403]) {
      let dead = false;
      await withRealParserProject(`PR-7 r6 scanned ${status}`, {
        respond: (endpoint, { key }) => {
          if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-scanned-user' });
          if (dead && endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(status, {});
          return null;
        },
      }, async ({ projectId, activationToken, key, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-scanned-user'));
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.ok(await readSucceeded(projectId), 'setup: the file was read');
        assert.equal(await workspaceStatusOf(projectId), 'ready', 'setup: Ready');
        dead = true;
        await callIpcRaw('figma:disconnect');
        requests.length = 0;
        try {
          assert.equal((await callIpcRaw('figma:connect', 'figd_r6-scanned-token')).success, true);
          assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
          assert.ok(await waitFor(() => metaCountFor(requests, key) >= 2), `${status}: the project polls after its connect check (Fable EM1)`);
          await new Promise(resolve => setTimeout(resolve, 300));
          await assertKeepsVersionNote(projectId, `${status} after the initial poll`);
          const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          assert.deepEqual(tier1For(requests, key), [], `${status}: nothing is read on its own`);
          assert.equal((await callIpcRaw('figma:status')).metaScopeMissing, false);
          await assertKeepsVersionNote(projectId, `${status} after a timer poll`);
          // The file is reachable again: a successful version check of the
          // same version replaces the note with the stored result.
          dead = false;
          requests.length = 0;
          await atLaterTime(20 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], `${status}: one version check, no read`);
          assert.notEqual(storedRowOf(projectId).warning, REFUSED_VERSION_NOTE, `${status}: the note is cleared`);
          // Fix round 7: the refusal itself ends with that version check.
          assert.equal(storedRowOf(projectId).versionCheckRefused, undefined, `${status}: the refusal is cleared`);
          const entry = await workspaceEntryOf(projectId);
          assert.equal(entry.figmaScanStatus, 'ready', `${status}: the stored result shows again`);
          assert.equal(Object.prototype.hasOwnProperty.call(entry, 'figmaScanNote'), false);
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    }
  });

  schedulerTest('Round 6 (c) (Neon r6 B1c, Fable r6 P2): paused, then Start Watching keeps the note, not "Changed"; Scan Now then reads, and its failure is Blocked', { timeout: 90000 }, async () => {
    await withRealParserProject('PR-7 r6 start watching', {
      respond: (endpoint, { key }) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-start-watching-user' });
        if (endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-start-watching-user'));
      // This project's first scan already ran.
      learnPolicy({ readFiles: [key], firstScans: [[projectId, key]] });
      await callIpcRaw('projects:pause', projectId);
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-start-watching-token')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        await assertKeepsVersionNote(projectId, 'after the connect');
        requests.length = 0;
        await callIpcRaw('projects:start-watching', projectId);
        assert.ok(await waitFor(() => metaCountFor(requests, key) >= 1), 'the first scan checked the version again');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`], 'nothing is read on its own');
        await assertKeepsVersionNote(projectId, 'after Start Watching');
        // Scan Now on that file is a real read; it fails, so it is Blocked.
        const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'manual');
        assert.ok(tier1For(requests, key).length >= 1, 'Scan Now tried to read');
        const row = storedRowOf(projectId);
        assert.equal(row.fileFetchStatus, 'failed');
        assert.notEqual(row.warning, REFUSED_VERSION_NOTE);
        assert.equal(await workspaceStatusOf(projectId), 'blocked');
        assert.equal(Object.prototype.hasOwnProperty.call(await workspaceEntryOf(projectId), 'figmaScanNote'), false);
        // A later timer poll leaves the blocked status as it is, and its
        // refused version check is not activity (item 4).
        requests.length = 0;
        const later = await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
        assert.deepEqual(tier1For(requests, key), []);
        assert.equal(await workspaceStatusOf(projectId), 'blocked', 'the note does not return over a real failure');
        assert.equal(later.candidateDiagnostics.readDecisionCounts['version-check-refused'], 1, JSON.stringify(later.candidateDiagnostics));
        assert.equal(metadataTestHooks.isFigmaPollResultActive(later), false, `the poll is idle: ${JSON.stringify(later)}`);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 6 item 3 (Neon r6 M1): a direct reconnect whose version check now succeeds clears the note; one still refused keeps it', { timeout: 60000 }, async () => {
    let metaStatus = 403;
    await withRealParserProject('PR-7 r6 reconnect', {
      respond: (endpoint, { key }) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-reconnect-user' });
        if (endpoint === `/v1/files/${key}/meta` && metaStatus !== 200) return apiResponse(metaStatus, {});
        return null;
      },
    }, async ({ projectId }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-reconnect-user'));
      await callIpcRaw('projects:pause', projectId);
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-reconnect-first')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        await assertKeepsVersionNote(projectId, 'after the first connect');
        // Still refused: the note again.
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-reconnect-second')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        await assertKeepsVersionNote(projectId, 'after a reconnect that is still refused');
        // Access restored, connect again without disconnecting.
        metaStatus = 200;
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-reconnect-third')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        assert.notEqual(storedRowOf(projectId).warning, REFUSED_VERSION_NOTE, 'the note is cleared');
        const entry = await workspaceEntryOf(projectId);
        assert.equal(Object.prototype.hasOwnProperty.call(entry, 'figmaScanNote'), false, 'and its badge field');
        assert.notEqual(entry.figmaScanStatus, 'blocked');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 6 item 2: a healthy second file in the same watched project is unaffected: its first scan reads, the refused file gets no tier 1', { timeout: 60000 }, async () => {
    const deadKey = 'R6DEADSECONDFILE';
    await withRealParserProject('PR-7 r6 two files', {
      respond: (endpoint) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-two-files-user' });
        if (endpoint.startsWith(`/v1/files/${deadKey}`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-two-files-user'));
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [
        { key: deadKey, requestedPageId: null, requestedNodeId: null },
        { key, requestedPageId: null, requestedNodeId: null },
      ];
      project.figmaSession = null;
      roundTripFakeStore();
      const rowFor = (fileKey) => storeInstance.data.projects.find(item => item.id === projectId)
        .figmaSession.trackedFiles.find(entry => entry.key === fileKey);
      requests.length = 0;
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-two-files-token')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        assert.ok(await waitFor(() => {
          const healthy = rowFor(key);
          return !!(healthy && healthy.fileFetchStatus === 'success');
        }, 5000), `the healthy file's first scan read it: ${JSON.stringify(apiOnly(requests))}`);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.ok(apiOnly(requests).includes(`/v1/files/${key}`), 'the healthy file was read');
        assert.deepEqual(tier1For(requests, deadKey), [], 'the refused file got no depth=1 and no read');
        assert.equal(rowFor(deadKey).warning, REFUSED_VERSION_NOTE);
        assert.notEqual(rowFor(key).warning, REFUSED_VERSION_NOTE);
        const workspace = await callIpcRaw('projects:get-asset-workspace', projectId);
        const entries = workspace.trackedFigmaFiles || [];
        assert.equal(entries.filter(entry => entry.figmaScanNote === 'version-not-checked').length, 1, 'only the refused file');
        assert.equal(entries.filter(entry => entry.figmaScanStatus === 'ready').length, 1, 'the healthy file is Ready');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 6 item 4 (Fable r6 M1): a refused version check is not poll activity, so its checks back off 60 → 120 → 240 → 300 s', { timeout: 60000 }, async () => {
    const { isFigmaPollResultActive } = metadataTestHooks;
    assert.equal(isFigmaPollResultActive({ errors: ['Metadata fetch failed.'], refusedVersionChecks: 1 }), false, 'its own error is not activity');
    assert.equal(isFigmaPollResultActive({ errors: ['Metadata fetch failed.', 'Figma file request failed.'], refusedVersionChecks: 1 }), true,
      'another error still is');
    assert.equal(isFigmaPollResultActive({ errors: ['Figma file request failed.'] }), true);
    assert.equal(isFigmaPollResultActive({ candidateDiagnostics: { readDecisionCounts: { 'version-not-checked': 1, 'version-check-refused': 1 } } }), false);
    for (const status of [404, 403]) {
      await withRealParserProject(`PR-7 r6 backoff ${status}`, {
        respond: (endpoint, { key }) => {
          if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-backoff-user' });
          if (endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(status, {});
          return null;
        },
      }, async ({ projectId, key, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-backoff-user'));
        learnPolicy({ readFiles: [key], firstScans: [[projectId, key]] });
        await callIpcRaw('projects:pause', projectId);
        try {
          assert.equal((await callIpcRaw('figma:connect', 'figd_r6-backoff-token')).success, true);
          assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
          await callIpcRaw('projects:start-watching', projectId);
          assert.ok(await waitFor(() => metaCountFor(requests, key) >= 2));
          await new Promise(resolve => setTimeout(resolve, 300));
          const token = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          requests.length = 0;
          const result = await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, token, 'timer'));
          const perPoll = apiOnly(requests);
          // The same requests a poll sent before this round: no new kind.
          assert.deepEqual(perPoll, status === 403 ? [`/v1/files/${key}/meta`, '/v1/me'] : [`/v1/files/${key}/meta`]);
          await assertKeepsVersionNote(projectId, `${status} timer poll`);
          assert.equal(result.refusedVersionChecks, 1, JSON.stringify(result));
          assert.equal(isFigmaPollResultActive(result), false, `${status}: the poll is idle: ${JSON.stringify(result)}`);
          // The scheduler with that result, and with the result as bf609e0
          // classified it (its error counted as activity).
          const pollsIn = async (pollResult) => {
            const h = createHarness({ poll: () => pollResult });
            h.scheduler.register('p1', 1);
            const intervals = [];
            const end = h.now + 30 * MINUTE;
            while (h.scheduler.entry('p1').nextDueAt <= end) {
              await h.advance(h.scheduler.entry('p1').nextDueAt - h.now);
              intervals.push(h.scheduler.entry('p1').intervalMs);
            }
            return { count: h.polls.length, intervals };
          };
          const now = await pollsIn(result);
          const before = await pollsIn({ ...result, refusedVersionChecks: undefined });
          assert.deepEqual(now.intervals.slice(0, 4), [120_000, 240_000, 300_000, 300_000], `${status}: the interval grows`);
          assert.ok(before.intervals.every(interval => interval === 60_000), 'at bf609e0 it stayed at 60 s');
          assert.ok(now.count * perPoll.length < before.count * perPoll.length,
            `${status}: ${now.count} polls (${now.count * perPoll.length} requests) in 30 min, against ${before.count} (${before.count * perPoll.length})`);
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    }
  });

  schedulerTest('Round 6 (Neon r6 N6-04): an open file\'s connect check still falls back to depth=1 when its /meta is refused', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r6 open connect', {
      respond: (endpoint, { key }) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r6-open-connect-user' });
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(403, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r6-open-connect-user'));
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open', 'setup: an open file');
      await callIpcRaw('projects:pause', projectId);
      requests.length = 0;
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r6-open-connect-token')).success, true);
        assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`, `/v1/files/${key}?depth=1`],
          `the open file's check fell back to depth=1: ${JSON.stringify(apiOnly(requests))}`);
        assert.equal((await callIpcRaw('figma:status')).metaScopeMissing, true, 'a readable file whose /meta is refused shows the token lacks it');
        // Round 6 completion: this paused synthetic project has no Figma
        // session (the harness creates it with none), and a connect check
        // that passes leaves a missing session as it is
        // (clearProjectFigmaConnectionUnavailable), as at bf609e0.  So no
        // row is stored.  The refused path would have created one with the
        // note.
        const row = storedRowOf(projectId);
        assert.equal(row, null, `no row and no note for an open file: ${JSON.stringify(row)}`);
        const entry = await workspaceEntryOf(projectId);
        assert.equal(Object.prototype.hasOwnProperty.call(entry, 'figmaScanNote'), false, 'no badge field');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Round 5 item 2 (Fable r5 F2): a project\'s first scan reads once even if the account read the file before; later scans follow the rules', { timeout: 60000 }, async () => {
    let version = '1';
    await withRealParserProject('PR-7 r5 first scans', { respond: twoPageAnswers('FIRSTSCANR5', () => version) }, async ({ requests }) => {
      const create = async (name, pageId) => {
        const created = await callIpcRaw('projects:create', name, 'branding', 'current-page',
          `https://www.figma.com/file/FIRSTSCANR5/Design?page-id=${encodeURIComponent(pageId)}`);
        assert.ok(created && created.id, JSON.stringify(created));
        return created.id;
      };
      const pageOne = await create('PR-7 r5 page one', '1:1');
      assert.ok(await readSucceeded(pageOne), 'the first project reads');
      assert.equal(metadataTestHooks.hasFigmaIdentityReadFile('FIRSTSCANR5'), true);
      // (a) Another page of the same file, in a new project.
      const pageTwo = await create('PR-7 r5 page two', '3:1');
      assert.ok(await readSucceeded(pageTwo), `another page reads: ${JSON.stringify(storedRowOf(pageTwo))}`);
      // (b) The same link again after the project was deleted.
      await callIpcRaw('projects:delete', pageTwo);
      const relinked = await create('PR-7 r5 relinked', '3:1');
      assert.ok(await readSucceeded(relinked), `a relink reads: ${JSON.stringify(storedRowOf(relinked))}`);
      // (c) A first link added to an existing project.
      const plain = await callIpcRaw('projects:create', 'PR-7 r5 no link yet', 'branding', 'current-page', null);
      assert.ok(plain && plain.id);
      const linked = await callIpcRaw('projects:set-figma-link', plain.id,
        { url: 'https://www.figma.com/file/FIRSTSCANR5/Design?page-id=1%3A1', scopeMode: 'current-page' });
      assert.equal(linked && linked.success, true, JSON.stringify(linked));
      if (!metadataTestHooks.getActiveWatchingActivationToken(plain.id)) await callIpcRaw('projects:start-watching', plain.id);
      assert.ok(await readSucceeded(plain.id), `a first link reads: ${JSON.stringify(storedRowOf(plain.id))}`);
      // Later background scans of that project follow the normal rules.
      version = '2';
      requests.length = 0;
      const token = metadataTestHooks.getActiveWatchingActivationToken(plain.id);
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(plain.id, token, 'timer'));
      assert.deepEqual(tier1For(requests, 'FIRSTSCANR5'), [], 'a later timer scan does not read an unknown-plan file');
      await atLaterTime(20 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(plain.id, token, 'initial'));
      assert.deepEqual(tier1For(requests, 'FIRSTSCANR5'), [], 'nor does a later first scan of the same project');
      for (const id of [pageOne, relinked, plain.id]) await callIpcRaw('projects:delete', id);
    });
  });

  schedulerTest('Round 5 item 2: a first scan during a real wait sends nothing', { timeout: 30000 }, async () => {
    let armed = false;
    await withRealParserProject('PR-7 r5 first scan wait', {
      respond: (endpoint) => {
        // A wait starts right after the link check (as a 429 elsewhere records it).
        if (armed && endpoint === '/v1/files/WAITFIRSTR5?depth=1') learnPolicy({ cooldowns: { unknown: Date.now() + 10 * MINUTE } });
        return twoPageAnswers('WAITFIRSTR5')(endpoint);
      },
    }, async ({ requests }) => {
      armed = true;
      const created = await callIpcRaw('projects:create', 'PR-7 r5 wait first', 'branding', 'current-page',
        'https://www.figma.com/file/WAITFIRSTR5/Design?page-id=1%3A1');
      assert.ok(created && created.id, JSON.stringify(created));
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.deepEqual(apiOnly(requests).filter(endpoint => endpoint.startsWith('/v1/files/WAITFIRSTR5')),
        ['/v1/files/WAITFIRSTR5?depth=1'], 'only the link check; the first scan waits');
      await callIpcRaw('projects:delete', created.id);
    });
  });

  schedulerTest('Fable r5 X3 / Round 5 item 2: a first read is spent even when it fails, and a package scan\'s read counts as the project\'s first scan', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r5 failed first read', {
      respond: (endpoint, { key }) => (endpoint === `/v1/files/${key}` ? apiResponse(500, {}) : null),
    }, async ({ projectId, activationToken, key, requests, api }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.equal(tier1For(requests, key).length, 1, 'one attempt');
      api.version = '8';
      requests.length = 0;
      // Even with the stored scan state gone (as a sign-in purges it).
      metadataTestHooks.purgeAllFigmaScanStateForTest();
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial'));
      assert.deepEqual(tier1For(requests, key), [], 'not tried again on its own');
    });
    await withRealParserProject('PR-7 r5 package first', {}, async ({ projectId, activationToken, key, requests, api }) => {
      await callIpcRaw('projects:pre-package-scan', projectId);
      assert.ok(tier1For(requests, key).length >= 1, 'the package scan read it');
      api.version = '8';
      requests.length = 0;
      metadataTestHooks.purgeAllFigmaScanStateForTest();
      await atLaterTime(10 * MINUTE, () => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial'));
      assert.deepEqual(tier1For(requests, key), [], 'a first scan after it does not read again');
    });
  });

  schedulerTest('Fable r5 X4 / X8: a package scan and a link check stop after a 429 on their own upgrader /me', { timeout: 30000 }, async () => {
    await withRealParserProject('PR-7 r5 own me 429', {
      respond: (endpoint) => (endpoint === '/v1/me' ? apiResponse(429, {}, { 'Retry-After': '120' }) : null),
    }, async ({ projectId, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(null);
      metadataTestHooks.resetFigmaIdentityLearningForTest();
      const scan = await callIpcRaw('projects:pre-package-scan', projectId);
      assert.ok(scan && scan.error, 'the package scan fails closed');
      assert.deepEqual(apiOnly(requests), ['/v1/me'], 'nothing after its own /me (X4)');
      resetPolicyState();
      metadataTestHooks.adoptFigmaIdentity(null);
      requests.length = 0;
      const created = await callIpcRaw('projects:create', 'PR-7 r5 link own me', 'branding', 'entire-file',
        'https://www.figma.com/file/OWNMELINKR5/Link');
      assert.equal(created && created.error, 'figma_rate_limited');
      assert.deepEqual(apiOnly(requests), ['/v1/me'], 'nothing after its own /me (X8)');
    });
  });

  schedulerTest('Fable r5 X7: an ordinary link check never joins a connect check of the same file', { timeout: 30000 }, async () => {
    let gate = null;
    let release = () => {};
    let metaCalls = 0;
    await withRealParserProject('PR-7 r5 join', {
      respond: async (endpoint) => {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'r5-join-user' });
        if (!endpoint.startsWith('/v1/files/JOINKEYR5')) return null;
        if (endpoint === '/v1/files/JOINKEYR5/meta') {
          if (!gate) return apiResponse(200, { file: { name: 'F', version: '1', last_touched_at: '2026-12-01T10:00:00Z' } });
          metaCalls += 1;
          if (metaCalls === 1) await gate;
          return apiResponse(403, {});
        }
        return apiResponse(200, twoPageDocument());
      },
    }, async () => {
      const created = await callIpcRaw('projects:create', 'PR-7 r5 join', 'branding', 'entire-file',
        'https://www.figma.com/file/JOINKEYR5/Join');
      assert.ok(created && created.id, JSON.stringify(created));
      await callIpcRaw('projects:pause', created.id);
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity('r5-join-user'));
      gate = new Promise(resolve => { release = resolve; });
      try {
        assert.equal((await callIpcRaw('figma:connect', 'figd_r5-join-token')).success, true);
        assert.ok(await waitFor(() => metaCalls >= 1), 'the connect check is waiting on /meta');
        // The user's own link check of the same file runs by itself: it may
        // fall back to depth=1 and succeeds.
        const linkEdit = await Promise.race([
          callIpcRaw('projects:set-figma-link', created.id, { url: 'https://www.figma.com/file/JOINKEYR5/Join', scopeMode: 'entire-file' }),
          new Promise(resolve => setTimeout(() => resolve('joined the connect check'), 2000)),
        ]);
        assert.equal(linkEdit && linkEdit.success, true, JSON.stringify(linkEdit));
      } finally {
        release();
        await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0);
        await callIpcRaw('figma:disconnect');
        await callIpcRaw('projects:delete', created.id);
      }
    });
  });

  schedulerTest('M3: a wait end is "in about N min/hours" or "after <date>", on any day of the month', () => {
    const { formatFigmaWaitEnd } = metadataTestHooks;
    const dec30 = new Date(2026, 11, 30, 12, 0, 0).getTime();
    assert.equal(formatFigmaWaitEnd(dec30 + 10 * MINUTE, dec30), 'in about 10 min');
    assert.equal(formatFigmaWaitEnd(dec30 + 20_000, dec30), 'in about 1 min');
    assert.equal(formatFigmaWaitEnd(dec30 + 60 * MINUTE, dec30), 'in about 1 hour');
    assert.equal(formatFigmaWaitEnd(dec30 + 36 * 60 * MINUTE, dec30), 'in about 36 hours');
    assert.equal(formatFigmaWaitEnd(dec30 + 3 * DAY, dec30), 'after January 2');
    for (const day of [1, 15, 28, 30, 31]) {
      const now = new Date(2026, 11, day, 23, 30).getTime();
      assert.doesNotMatch(formatFigmaWaitEnd(now + 5 * MINUTE, now), /within/);
    }
  });
  // The read stage: a timer read reserves tier 1 and tier 2 or waits;
  // Scan Now, a link change and the first scan never wait.
  async function withDecidingFigmaParser(work) {
    const previousFigmaStub = STUBS.get('./parsers/figma');
    const { FigmaParser } = require('../parsers/figma');
    const decisions = [];
    let changeVersion = '1';
    let readWarning = null;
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
          scan.scopeEntries = [{ ...scan.scopeEntries[0], readDecision: 'read', changeToken, warning: readWarning }];
        }
        return scan;
      }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: DecidingFigmaParser }));
    try {
      return await work({
        decisions,
        setVersion: (version) => { changeVersion = version; },
        setReadWarning: (warning) => { readWarning = warning; },
      });
    } finally {
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
    }
  }

  schedulerTest('PR-7: a timer read waits for the shared budget, its reserve and user reads; Scan Now, a link change and the first scan never wait; Start Watching again does (round 9)', { timeout: 20000 }, async () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    const realNow = Date.now;
    try {
      await withDecidingFigmaParser(async ({ decisions, setVersion }) => {
        const synthetic = await createSyntheticFigmaScanProject('PR-7 budget');
        const { projectId, activationToken, fileKey } = synthetic;
        // Timer reads happen only on an open file (a Dev/Full seat, Pro plan).
        resetPolicyState(scheduler);
        learnPolicy({ seat: 'high', plans: { [fileKey]: 'pro' } });
        scheduler.charge(1, 50, 'pro');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.equal(decisions.at(-1).reason, 'request-budget');
        assert.equal(decisions.at(-1).scopeEntry.fileFetchStatus, 'not-attempted');
        for (const trigger of ['initial', 'manual', 'link-change']) {
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, trigger);
          assert.equal(decisions.at(-1), null, `${trigger} reads`);
        }
        Date.now = () => realNow() + 10 * 60_000;
        setVersion('2');
        // Only the reserve left: a timer read waits (Fable R3: tier 2 too).
        scheduler.resetBudget();
        const reserve = metadataTestHooks.FIGMA_RATE_LIMITS.backgroundReserve;
        scheduler.charge(2, getFigmaRatesPerMinute('high', 'pro')[2] - reserve[2], 'pro');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        const deferred = decisions.at(-1);
        assert.equal(deferred.reason, 'request-budget');
        assert.equal(deferred.scopeEntry.readDeferredReason, 'paced');
        assert.match(deferred.scopeEntry.warning, /^Figma file changed\. Crate reads it again within \d+ min\.$/);
        // A user read in flight: the timer read yields.
        scheduler.resetBudget();
        const end = metadataTestHooks.beginFigmaUserInitiatedRead();
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        end();
        assert.equal(decisions.at(-1).reason, 'request-budget');
        // With budget back and no user read, the timer reads.
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.equal(decisions.at(-1), null);
        // Round 9 (Sol S9-3, Bryant): only the project's genuine first scan
        // (the 'initial' read above) never waits.  Start Watching again on a
        // file this project already read is background work: a changed file
        // waits for the budget and leaves the reserve.  Scan Now still reads.
        Date.now = () => realNow() + 20 * 60_000;
        setVersion('3');
        scheduler.resetBudget();
        scheduler.charge(1, 50, 'pro');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.equal(decisions.at(-1) && decisions.at(-1).reason, 'request-budget', 'Start Watching again waits');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.equal(decisions.at(-1), null, 'Scan Now reads');
      });
    } finally {
      Date.now = realNow;
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('Round 4 item 5: a row keeps its own note and gains no estimate note', { timeout: 20000 }, async () => {
    await withDecidingFigmaParser(async ({ setReadWarning }) => {
      const { projectId, activationToken, fileKey } = await createSyntheticFigmaScanProject('PR-7 r4 own note');
      resetPolicyState();
      try {
        learnPolicy({ plans: { [fileKey]: 'starter' }, files: { [fileKey]: 6 } });
        setReadWarning('Crate found no exportable image assets on that page.');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.equal(trackedRow(projectId).warning, 'Crate found no exportable image assets on that page.');
      } finally {
        resetPolicyState();
      }
    });
  });

  schedulerTest('X2/X3/X11: Scan Now, a link change and a package scan count as user reads, and the app scheduler yields to them', { timeout: 30000 }, async () => {
    let release = null;
    await withRealParserProject('PR-7 r2 priority', {
      respond: async (endpoint, { key }) => {
        if (endpoint === `/v1/files/${key}` && release === null) {
          await new Promise(resolve => { release = resolve; });
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, requests, scheduler, api }) => {
      const held = async (start) => {
        release = null;
        const running = start();
        for (let attempt = 0; attempt < 400 && release === null; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(typeof release, 'function', 'the read is held');
        const during = metadataTestHooks.figmaUserReadsInFlightForTest();
        release();
        await running;
        return during;
      };
      for (const trigger of ['manual', 'link-change']) {
        api.version = String(Number(api.version) + 1);
        assert.equal(await held(() => metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, trigger)), 1, `${trigger} is a user read`);
      }
      api.version = String(Number(api.version) + 1);
      assert.equal(await held(() => callIpcRaw('projects:pre-package-scan', projectId)), 1, 'a package scan is a user read');
      assert.equal(metadataTestHooks.figmaUserReadsInFlightForTest(), 0, 'every user read ended');
      // The app's own scheduler yields while one is in flight.
      requests.length = 0;
      scheduler.register(projectId, activationToken);
      const end = metadataTestHooks.beginFigmaUserInitiatedRead();
      try {
        scheduler.fire();
        const entry = scheduler.entry(projectId);
        assert.equal(entry.running, false, 'no timer poll while a user read is in flight');
        assert.ok(entry.nextDueAt - Date.now() <= 2500, 'looked at again in about 2 s');
        assert.deepEqual(apiOnly(requests), []);
      } finally {
        end();
        scheduler.unregister(projectId);
      }
      void key;
    });
  });

  schedulerTest('X10: the app passes a file\'s pacing wait to the scheduler, so the next poll comes when it ends (M1)', { timeout: 20000 }, async () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    await withDecidingFigmaParser(async ({ decisions, setVersion }) => {
      const synthetic = await createSyntheticFigmaScanProject('PR-7 r2 wait wiring');
      const { projectId, activationToken, fileKey } = synthetic;
      resetPolicyState(scheduler);
      learnPolicy({ seat: 'high', plans: { [fileKey]: 'pro' } });
      try {
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        setVersion('2');
        await atLaterTime(30_000, async () => {
          scheduler.register(projectId, activationToken);
          scheduler.fire();
          for (let attempt = 0; attempt < 200 && (scheduler.entry(projectId) || {}).running !== false; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          for (let attempt = 0; attempt < 200 && scheduler.entry(projectId).running; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          assert.equal(decisions.at(-1).reason, 'paced');
          const due = scheduler.entry(projectId).nextDueAt - Date.now();
          assert.ok(due > 0 && due <= 32_000, `due in ${due} ms, when the 60 s pace ends (not the ~60 s interval)`);
        });
      } finally {
        scheduler.unregister(projectId);
        resetPolicyState(scheduler);
      }
    });
  });

  // ---------- Round 10: every automatic request, accounting and the dead-link warning ----------
  // Bryant (2026-12-03, Sentinel_edd23a52): all automatic Figma requests obey
  // the live wait at dispatch, including Current Page lookups, image fills,
  // renders and backup links; allowance, refill and first-scan reservation
  // follow the actual account and file; Start Watching again cannot spend
  // the manual reserve; an open file no longer accessible on reconnect shows
  // the persistent warning without stopping healthy siblings.  The twelve
  // hosted-confirmed reviewer cases (closed #394) and Astra's control, as
  // permanent regressions.
  function recordPeerWaitR10(planTier = 'pro') {
    metadataTestHooks.handleFigmaApiRequest({
      tier: 3, fileKey: 'R10PEER', status: 429, planTier, retryAfterMs: 30_000,
    });
  }

  for (const kind of ['image-fill', 'render', 'current-page']) {
    schedulerTest('Round 10 (Astra R10): timer honors a peer wait before the next ' + kind + ' request', { timeout: 30000 }, async () => {
      let started = false;
      await withRealParserProject('Astra R10 ' + kind, {
        respond(endpoint, { key, api }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          const first = '/v1/files/' + key + (kind === 'current-page' ? '?ids=2%3A1' : '');
          if (endpoint === first) {
            started = true;
            recordPeerWaitR10();
            const doc = twoPageDocument(api.version);
            if (kind === 'render') {
              const node = doc.document.children[0].children[0];
              delete node.fills;
              node.exportSettings = [{ format: 'PNG' }];
              doc.document.children.length = 1;
            }
            return apiResponse(200, doc);
          }
          return null;
        },
      }, async ({ projectId, activationToken, key, requests }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
        if (kind === 'current-page') setLocatorR9(projectId, { key, requestedNodeId: '2:1' }, 'current-page');
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.ok(started, 'setup: timer sent the document or node request');
        assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil(key) > Date.now(), 'setup: peer wait applies');
        const first = '/v1/files/' + key + (kind === 'current-page' ? '?ids=2%3A1' : '');
        assert.deepEqual(requests.slice(requests.indexOf(first) + 1), [], 'no API sends after the peer wait');
      });
    });
  }

  schedulerTest('Round 10 (Astra R10): changed Current Page on Start Watching spends just one Tier 1 token', { timeout: 30000 }, async () => {
    // An export-only document: one page read and one Tier 1 render are
    // possible.  The page id is explicit, so there is no locator ambiguity.
    await withRealParserProject('Astra R10 page render reserve', {
      respond(endpoint, { key, api }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key + '?ids=1%3A1') {
          const doc = twoPageDocument(api.version);
          const node = doc.document.children[0].children[0];
          delete node.fills;
          node.exportSettings = [{ format: 'PNG' }];
          doc.document.children.length = 1;
          return apiResponse(200, doc);
        }
        if (endpoint.startsWith('/v1/images/' + key + '?')) {
          return apiResponse(200, { images: { '2:1': 'https://cdn.figma.test/render.png' } });
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, scheduler, requests, api }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      setLocatorR9(projectId, { key, requestedPageId: '1:1' }, 'current-page');
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const page = '/v1/files/' + key + '?ids=1%3A1';
      const render = '/v1/images/' + key + '?';
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.ok(requests.includes(page) && requests.some(endpoint => endpoint.startsWith(render)), 'setup: both sends observed');
      assert.ok(await readSucceeded(projectId), 'setup: earlier read complete');
      api.version = '8';
      await withFrozenClock(async () => {
        const reserve = leaveOneAboveReserve(scheduler);
        requests.length = 0;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.ok(requests.includes(page), 'one token admits the page');
        assert.deepEqual({ renders: requests.filter(endpoint => endpoint.startsWith(render)).length, balance: scheduler.available(1, 'pro') },
          { renders: 0, balance: reserve }, 'second send waits and the reserve remains after settlement');
      }, 10 * MINUTE);
    });
  });

  schedulerTest('Round 10 (Astra R10): diagnostic token check honors an identity-wide wait learned during metadata', { timeout: 30000 }, async () => {
    await withRealParserProject('Astra R10 diagnostic wait', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key + '/meta') {
          recordPeerWaitR10(null);
          return apiResponse(403, {});
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      learnPolicy({ plans: { [key]: 'starter' } });
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
      const index = requests.indexOf('/v1/files/' + key + '/meta');
      assert.ok(index >= 0 && metadataTestHooks.getFigmaPlanCooldownUntil(key) > Date.now());
      assert.deepEqual(requests.slice(index + 1), [], 'no diagnostic /me during a global wait');
    });
  });

  schedulerTest('Round 10 (Astra R10): reconnect keeps the exact deadline of a waiting alternate', { timeout: 30000 }, async () => {
    const alternate = 'R10ALTERNATE';
    await withRealParserProject('Astra R10 alternate deadline', {}, async ({ projectId, key }) => {
      await pauseWithLinksR8(projectId, [key], 'entire-file');
      setLocatorR9(projectId, { key, candidateKeys: [key, alternate] });
      await withFrozenClock(async () => {
        const until = Date.now() + 30_000;
        learnPolicy({ seat: 'high', plans: { [key]: 'org', [alternate]: 'pro' }, cooldowns: { pro: until } });
        assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil(key), 0);
        assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil(alternate), until);
        await metadataTestHooks.startFigmaConnectPreflights().settled;
        const project = storeInstance.data.projects.find(item => item.id === projectId);
        assert.equal(metadataTestHooks.getFigmaRateLimitRetryAt(projectId, project), until, 'project inherits the actual candidate deadline');
      });
    });
  });

  schedulerTest('Round 10 (Astra R10): open sibling keeps its depth check when metadata is unavailable', { timeout: 30000 }, async () => {
    const capped = 'R10CAPPEDSIBLING';
    await withRealParserProject('Astra R10 mixed timer', {}, async ({ projectId, activationToken, key, requests }) => {
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key }, { key: capped }];
      project.figmaSession = null;
      roundTripFakeStore();
      learnPolicy({ seat: 'high', seatFiles: [key], plans: { [key]: 'pro', [capped]: 'starter' } });
      metadataTestHooks.updateFigmaRequestState({ noMetaAt: Date.now() });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(capped), 'capped');
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
      assert.deepEqual(fileRequestsFor(requests, capped), []);
      assert.ok(requests.includes('/v1/files/' + key + '?depth=1'), 'eligible sibling checks its own version');
    });
  });

  schedulerTest('Round 10 (Astra R10 control): reconnect rechecks a live wait between depth and streamed node lookup', { timeout: 30000 }, async () => {
    await withRealParserProject('Astra R10 reconnect node', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/files/' + key + '?depth=1') {
          recordPeerWaitR10();
          return apiResponse(200, twoPageDocument());
        }
        return null;
      },
    }, async ({ key, requests }) => {
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      requests.length = 0;
      const result = await metadataTestHooks.preflightTrackedFigmaLocator({ key, requestedNodeId: '2:1' }, 'current-page', { connectCheck: true });
      assert.deepEqual({ requests: fileRequestsFor(requests, key), error: result.error },
        { requests: ['/v1/files/' + key + '?depth=1'], error: 'figma_rate_limited' });
    });
  });

  schedulerTest('Round 10 (Astra R10): a later initial poll refunds the identity that reserved its tokens', { timeout: 30000 }, async () => {
    let arm = false;
    let switched = false;
    let second;
    await withRealParserProject('Astra R10 refund identity', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (arm && endpoint === '/v1/files/' + key + '/images') {
          // Tier 1 for A already answered.  Only a Tier 2 response is pending.
          metadataTestHooks.adoptFigmaIdentity(second);
          switched = true;
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, api, scheduler }) => {
      const keyer = metadataTestHooks.getFigmaQuotaKeyer();
      const first = keyer.identity(astraUserId);
      second = keyer.identity('synthetic-r10-second');
      metadataTestHooks.adoptFigmaIdentity(first);
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.ok(await readSucceeded(projectId));
      api.version = '8';
      await withFrozenClock(async () => {
        metadataTestHooks.adoptFigmaIdentity(second);
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        scheduler.charge(1, scheduler.available(1, 'pro') - 3, 'pro');
        metadataTestHooks.adoptFigmaIdentity(first);
        const before = scheduler.available(1, 'pro');
        arm = true;
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        assert.ok(switched, 'setup: current identity changed after A received its document');
        const secondAfter = scheduler.available(1, 'pro');
        metadataTestHooks.adoptFigmaIdentity(first);
        assert.deepEqual({ first: scheduler.available(1, 'pro'), second: secondAfter },
          { first: before - 1, second: 3 }, 'only A paid for the document; B receives no Tier 1 credit');
      }, 10 * MINUTE);
    });
  });

  for (const recovery of ['image-fill map', 'Tier 1 render']) {
    schedulerTest(`Round 10 (Sol R10): a timer stops the ${recovery} when a peer starts a same-plan wait during the document read`, { timeout: 30000 }, async () => {
      let startWait = false;
      let learnedWait = 0;
      const peer = 'SOLR10SAMEPLANPEER';
      await withRealParserProject(`Sol R10 ${recovery} wait`, {
        respond(endpoint, { key, api }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (endpoint === `/v1/files/${key}`) {
            if (startWait) {
              metadataTestHooks.handleFigmaApiRequest({
                tier: 1, fileKey: peer, status: 429, planTier: 'pro',
                rateLimitType: 'high', retryAfterMs: 120000,
              });
              learnedWait = metadataTestHooks.getFigmaPlanCooldownUntil(key);
            }
            if (recovery === 'Tier 1 render') {
              return apiResponse(200, {
                version: api.version,
                document: { id: '0:0', type: 'DOCUMENT', children: [
                  { id: '1:1', type: 'CANVAS', name: 'Page', children: [
                    { id: '2:1', type: 'FRAME', name: 'Export', exportSettings: [{ format: 'PNG' }] },
                  ] },
                ] },
              });
            }
          }
          if (endpoint.startsWith(`/v1/images/${key}?`)) {
            return apiResponse(200, { images: { '2:1': 'https://cdn.figma.test/render.png' } });
          }
          return null;
        },
      }, async ({ projectId, activationToken, key, requests, api }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
        learnPolicy({ seat: 'high', plans: { [key]: 'pro', [peer]: 'pro' } });
        const initialRequests = [`/v1/files/${key}/meta`, `/v1/files/${key}`];
        const followUp = recovery === 'Tier 1 render'
          ? `/v1/images/${key}?ids=2:1&format=png&scale=2`
          : `/v1/files/${key}/images`;
        await withFrozenClock(async () => {
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
          assert.deepEqual(apiOnly(requests), [...initialRequests, followUp], 'the no-wait control needs the follow-up');
        });

        api.version = '8';
        requests.length = 0;
        startWait = true;
        await withFrozenClock(async () => {
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
          assert.equal(learnedWait, Date.now() + 120000, 'the wait arrived after the document started');
          assert.deepEqual(apiOnly(requests), initialRequests, 'the next API send must stop at the live wait');
          assert.equal(metadataTestHooks.getFigmaRateLimitRetryAt(projectId), learnedWait);
        }, 20 * MINUTE);
      });
    });
  }

  schedulerTest('Round 10 (Sol R10): no read history does not give an unresolved unknown alternate its own first-scan consent', { timeout: 30000 }, async () => {
    const alternate = 'SOLR10UNKNOWNALTERNATE';
    await withRealParserProject('Sol R10 unknown alternate', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}` || endpoint === `/v1/files/${alternate}/meta`) {
          return apiResponse(404, {});
        }
        return answerFor(alternate)(endpoint);
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      setLocatorR9(projectId, { key, candidateKeys: [key, alternate] });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(alternate), 'unknown');
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.ok(requests.includes(`/v1/files/${key}`), 'the linked primary gets its first attempt');
      assert.deepEqual(fileRequestsFor(requests, alternate), [`/v1/files/${alternate}/meta`]);
    });
  });

  schedulerTest('Round 10 (Sol R10): a timer hold still costs one at dispatch after the bucket has refilled', async () => {
    let releasePoll;
    const dispatchReady = new Promise(resolve => { releasePoll = resolve; });
    let granted;
    let remaining;
    const harness = createHarness({
      seat: 'high',
      cost: () => ({ tier: 1, count: 1, plan: 'pro' }),
      async poll(projectId, scheduler) {
        await dispatchReady;
        granted = scheduler.takeForDispatch(1, 'pro', {
          headroom: FIGMA_RATE_LIMITS.backgroundReserve[1],
          projectId,
        });
        remaining = scheduler.available(1, 'pro');
        return {};
      },
    });
    const { scheduler, advance, settle } = harness;
    const capacity = scheduler.capacity(1, 'pro');
    scheduler.register('sol-r10-hold', 1);
    try {
      await advance(MINUTE);
      assert.equal(harness.polls.length, 1, 'the scheduler reserved one token and started the poll');
      await advance(Math.ceil(MINUTE / capacity));
      releasePoll();
      await settle();
      assert.equal(granted, true);
      assert.equal(remaining, capacity - 1, 'the send spent one token at dispatch');
      assert.equal(scheduler.available(1, 'pro'), capacity - 1, 'cleanup left the same one-token debit');
    } finally {
      releasePoll();
      await settle();
      scheduler.unregister('sol-r10-hold');
    }
  });

  // Round 10 (Astra r10 F3, unit): a hold is given back to, and spent from,
  // the identity it was taken for, whichever identity is current by then.
  schedulerTest('Round 10: a hold belongs to the identity that took it', () => {
    let identity = 'A';
    const scheduler = createFigmaRequestScheduler({
      now: () => 1_000_000,
      setTimer: () => 1,
      clearTimer: () => {},
      runPoll: async () => ({}),
      getSeat: () => 'high',
      getIdentity: () => identity,
    });
    const capacity = scheduler.capacity(1, 'pro');
    const holds = [];
    assert.equal(scheduler.reserve(null, [1, 1], 'pro', { holds }), true);
    assert.equal(scheduler.available(1, 'pro'), capacity - 2, 'A holds two');
    identity = 'B';
    assert.equal(scheduler.available(1, 'pro'), capacity, 'B is untouched');
    assert.equal(scheduler.takeForDispatch(1, 'pro', { holds }), true, 'a send spends one of A\'s holds');
    scheduler.release(holds);
    assert.equal(scheduler.available(1, 'pro'), capacity, 'B gets nothing back');
    identity = 'A';
    assert.equal(scheduler.available(1, 'pro'), capacity - 1, 'A paid exactly the one send');
  });

  schedulerTest('Astra R11 stored-token identification waits when a peer imposes a wait during token retrieval', async () => {
    await withRealParserProject('Astra R11 stored identity', {
      respond(endpoint) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: 'synthetic-r11-upgrader' });
        return null;
      },
    }, async ({ key, projectId, activationToken, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(null);
      const { FigmaParser } = STUBS.get('./parsers/figma')();
      const original = FigmaParser.prototype.getStoredToken;
      let injected = false;
      FigmaParser.prototype.getStoredToken = async function () {
        if (!injected) {
          injected = true;
          metadataTestHooks.handleFigmaApiRequest({ tier: 3, status: 429, retryAfterMs: 30000 });
        }
        return original.call(this);
      };
      requests.length = 0;
      try {
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.ok(injected && metadataTestHooks.getFigmaPlanCooldownUntil(key) > Date.now());
        assert.deepEqual(apiOnly(requests), [], 'the stored-token identification request also waits');
      } finally {
        FigmaParser.prototype.getStoredToken = original;
      }
    });
  });

  for (const status of [200, 429]) {
    schedulerTest('Astra R11 a late ' + status + ' belongs to the sending identity', async () => {
      let second;
      await withRealParserProject('Astra R11 late response', {
        respond(endpoint, { key }) {
          if (endpoint !== '/v1/files/' + key) return null;
          metadataTestHooks.adoptFigmaIdentity(second);
          return apiResponse(status, {}, status === 429 ? { 'Retry-After': '45', 'X-Figma-Plan-Tier': 'pro' } : {});
        },
      }, async ({ key, scheduler }) => {
        const first = metadataTestHooks.getFigmaRateLimitPolicy().identity;
        second = metadataTestHooks.getFigmaQuotaKeyer().identity('synthetic-r11-other');
        metadataTestHooks.adoptFigmaIdentity(second);
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        metadataTestHooks.adoptFigmaIdentity(first);
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        await withFrozenClock(async () => {
          const { FigmaParser } = require('../parsers/figma');
          const request = new FigmaParser()._fetchAPI('/files/' + key, 'synthetic-token');
          if (status === 429) await assert.rejects(request);
          else await request;
          const snapshot = () => ({
            count: metadataTestHooks.getFigmaMonthlyTier1Used('pro'),
            until: metadataTestHooks.getFigmaPlanCooldownUntil(key),
            balance: scheduler.available(1, 'pro'),
          });
          assert.equal(metadataTestHooks.getFigmaRateLimitPolicy().identity, second);
          const b = snapshot();
          metadataTestHooks.adoptFigmaIdentity(first);
          assert.deepEqual({ a: snapshot(), b }, {
            a: { count: Number(status === 200), until: status === 429 ? Date.now() + 45000 : 0, balance: 9 },
            b: { count: 0, until: 0, balance: 10 },
          });
        });
      });
    });
  }

  schedulerTest('Astra R11 releasing a high-seat hold while a low seat is current preserves the owner balance', () => {
    let account = 'A';
    const scheduler = createFigmaRequestScheduler({
      now: () => 1000000, getIdentity: () => account,
      getSeat: (_plan, owner = account) => owner === 'A' ? 'high' : 'low',
      runPoll: async () => ({}),
    });
    const holds = [];
    const before = scheduler.available(1, 'pro');
    assert.equal(before, 10);
    assert.equal(scheduler.reserve(null, [1], 'pro', { holds }), true);
    account = 'B';
    assert.equal(scheduler.available(1, 'pro'), 1);
    scheduler.release(holds);
    account = 'A';
    assert.equal(scheduler.available(1, 'pro'), before, 'no time passed and neither account sent a request');
  });

  for (const action of ['Scan Now', 'Package']) {
    schedulerTest('Astra R11 ' + action + ' can use the manual reserve during a background page read', { timeout: 30000 }, async () => {
      let release;
      const held = new Promise(resolve => { release = resolve; });
      let started = false;
      let armed = false;
      await withRealParserProject('Astra R11 explicit ' + action, {
        async respond(endpoint, { key, api }) {
          if (endpoint === '/v1/files/' + key + '?ids=1%3A1') {
            if (armed) {
              started = true;
              await held;
            }
            const doc = twoPageDocument(api.version);
            doc.document.children.length = 1;
            const node = doc.document.children[0].children[0];
            delete node.fills;
            node.exportSettings = [{ format: 'PNG' }];
            return apiResponse(200, doc);
          }
          if (endpoint.startsWith('/v1/images/' + key + '?')) {
            return apiResponse(200, { images: { '2:1': 'https://cdn.figma.test/render.png' } });
          }
          return null;
        },
      }, async ({ projectId, activationToken, key, requests, scheduler, api }) => {
        setLocatorR9(projectId, { key, requestedPageId: '1:1' }, 'current-page');
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.ok(await readSucceeded(projectId), 'an earlier read of this file completed');
        api.version = '8';
        armed = true;
        requests.length = 0;
        await withFrozenClock(async () => {
          leaveOneAboveReserve(scheduler);
          const poll = metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
          let explicit;
          try {
            assert.ok(await waitTurns(() => started), 'automatic page read began');
            explicit = callIpcRaw(action === 'Package' ? 'projects:pre-package-scan' : 'figma:scan-project', projectId);
            if (action === 'Package') {
              assert.ok(await waitTurns(() => metadataTestHooks.astraR11Readers(projectId) >= 2 ||
                requests.filter(url => url === '/v1/files/' + key + '?ids=1%3A1').length >= 2),
                'the package joined the running read or started its own');
            } else {
              // Allow an implementation to queue Scan Now or promote the ongoing read.
              await new Promise(resolve => setImmediate(resolve));
            }
          } finally {
            release();
            await Promise.allSettled([poll, explicit]);
          }
          const result = await explicit;
          assert.equal(result.error, undefined, 'the explicit action can finish this version');
          assert.equal(requests.filter(url => url.startsWith('/v1/images/' + key + '?')).length, 1,
            'the requested render may use the one remaining token');
        }, 10 * MINUTE);
      });
    });
  }

  schedulerTest('Astra R11 control team discovery honors a peer wait between the team and project list', async () => {
    const team = 'r11-synthetic-team';
    await withRealParserProject('Astra R11 team wait', {
      respond(endpoint) {
        if (endpoint === '/v1/teams/' + team) {
          metadataTestHooks.handleFigmaApiRequest({ tier: 3, status: 429, retryAfterMs: 45000 });
          return apiResponse(200, { name: 'Synthetic team' });
        }
        return null;
      },
    }, async ({ requests }) => {
      const { FigmaParser } = require('../parsers/figma');
      const gate = metadataTestHooks.createFigmaBackgroundDispatchGate({ trigger: 'timer' });
      requests.length = 0;
      await new FigmaParser().discoverRecentFiles({ teamIds: [team], token: 'synthetic-token', dispatchGate: gate });
      assert.deepEqual(apiOnly(requests), ['/v1/teams/' + team]);
    });
  });

  schedulerTest('Astra R11 team discovery shares its own Retry-After with other projects', async () => {
    const team = 'r11-synthetic-team';
    await withRealParserProject('Astra R11 team response', {
      respond(endpoint) {
        if (endpoint === '/v1/teams/' + team) return apiResponse(429, {}, { 'Retry-After': '45' });
        return null;
      },
    }, async ({ requests, key, projectId, activationToken }) => {
      const { FigmaParser } = require('../parsers/figma');
      const gate = metadataTestHooks.createFigmaBackgroundDispatchGate({ trigger: 'timer' });
      requests.length = 0;
      await withFrozenClock(async () => {
        await new FigmaParser().discoverRecentFiles({ teamIds: [team], token: 'synthetic-token', dispatchGate: gate });
        assert.equal(requests[0], '/v1/teams/' + team);
        const until = metadataTestHooks.getFigmaPlanCooldownUntil(key);
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.deepEqual({ until, requests: apiOnly(requests) }, { until: Date.now() + 45000, requests: ['/v1/teams/' + team] });
      });
    });
  });

  schedulerTest('Astra R11 a render rechecks its file eligibility when learned seat eligibility expires', async () => {
    const realNow = Date.now;
    let now = realNow();
    let changed = false;
    Date.now = () => now;
    try {
      await withRealParserProject('Astra R11 live seat', {
        respond(endpoint, { key, api }) {
          if (endpoint !== '/v1/files/' + key) return null;
          now += 2000;
          changed = true;
          const doc = twoPageDocument(api.version);
          doc.document.children.length = 1;
          const node = doc.document.children[0].children[0];
          delete node.fills;
          node.exportSettings = [{ format: 'PNG' }];
          return apiResponse(200, doc);
        },
      }, async ({ projectId, activationToken, key, requests }) => {
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        const policy = metadataTestHooks.getFigmaRateLimitPolicy();
        policy.records.identities[policy.identity].files[fileHash(key)].seatAt = now - FIGMA_RATE_LIMITS.learnedStateMaxAgeMs + 1000;
        metadataTestHooks.setFigmaRateLimitPolicy(policy);
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
        assert.ok(changed, 'the eligible timer document arrived');
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
        assert.equal(metadataTestHooks.getFigmaPlanCooldownUntil(key), 0);
        assert.deepEqual(requests.filter(url => url.startsWith('/v1/images/' + key + '?')), [],
          'a timer must not spend Tier 1 once the actual file is no longer open');
      });
    } finally {
      Date.now = realNow;
    }
  });


  schedulerTest('Sol R11: a background hold rechecks the manual reserve at dispatch', () => {
    const scheduler = createFigmaRequestScheduler({
      now: () => 1_000_000,
      setTimer: () => 1,
      clearTimer: () => {},
      runPoll: async () => ({}),
      getSeat: () => 'high',
    });
    for (const tier of [1, 2]) {
      const holds = [];
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[tier];
      scheduler.charge(tier, scheduler.capacity(tier, 'pro') - reserve - 1, 'pro');
      assert.equal(scheduler.reserve(null, tier, 'pro', { holds, headroom: { [tier]: reserve } }), true);
      assert.equal(scheduler.available(tier, 'pro'), reserve);
      scheduler.charge(tier, 1, 'pro');
      const dispatched = scheduler.takeForDispatch(tier, 'pro', { holds, headroom: reserve });
      scheduler.release(holds);
      assert.deepEqual({ dispatched, balance: scheduler.available(tier, 'pro') },
        { dispatched: false, balance: reserve }, 'the intervening manual debit used the only token above the reserve');
    }
  });

  schedulerTest('Sol R11: releasing a former account hold uses its own seat', () => {
    let identity = 'A';
    const scheduler = createFigmaRequestScheduler({
      now: () => 1_000_000,
      setTimer: () => 1,
      clearTimer: () => {},
      runPoll: async () => ({}),
      getIdentity: () => identity,
      getSeat: (_plan, bucketIdentity = identity) => bucketIdentity === 'A' ? 'high' : 'low',
    });
    const holds = [];
    const original = scheduler.available(1, 'pro');
    assert.equal(scheduler.reserve(null, 1, 'pro', { holds }), true);
    identity = 'B';
    const other = scheduler.available(1, 'pro');
    scheduler.release(holds);
    identity = 'A';
    assert.equal(scheduler.available(1, 'pro'), original, 'releasing an unspent hold must preserve A’s balance');
    identity = 'B';
    assert.equal(scheduler.available(1, 'pro'), other);
  });

  schedulerTest('Sol R11: a late metadata Retry-After stays with the account that sent it', { timeout: 30000 }, async () => {
    let second;
    let switched = false;
    await withRealParserProject('Sol R11 response identity', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key + '/meta') {
          metadataTestHooks.adoptFigmaIdentity(second);
          switched = true;
          return apiResponse(429, {}, { 'Retry-After': 120, 'X-Figma-Plan-Tier': 'pro' });
        }
        return null;
      },
    }, async ({ key, scheduler }) => {
      const keyer = metadataTestHooks.getFigmaQuotaKeyer();
      const first = keyer.identity(astraUserId);
      second = keyer.identity('synthetic-sol-r11-second');
      await withFrozenClock(async () => {
        metadataTestHooks.adoptFigmaIdentity(second);
        const before = scheduler.available(3, 'pro');
        metadataTestHooks.adoptFigmaIdentity(first);
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        const check = await metadataTestHooks.preflightTrackedFigmaLocator({ key }, 'entire-file', { connectCheck: true });
        assert.equal(check.error, 'figma_rate_limited');
        assert.ok(switched, 'setup: B was adopted before the mock returned A’s response');
        assert.deepEqual({
          firstWait: storedRecord(first).cooldowns.pro || 0,
          secondWait: storedRecord(second).cooldowns.pro || 0,
          secondBalance: scheduler.available(3, 'pro'),
        }, { firstWait: Date.now() + 120_000, secondWait: 0, secondBalance: before });
      });
    });
  });

  schedulerTest('Sol R11: the stored-token identity lookup honors an active wait', { timeout: 30000 }, async () => {
    await withRealParserProject('Sol R11 upgrader wait', {
      respond(endpoint) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        return null;
      },
    }, async ({ requests }) => {
      metadataTestHooks.adoptFigmaIdentity(null);
      metadataTestHooks.handleFigmaApiRequest({ tier: 3, status: 429, retryAfterMs: 120_000 });
      assert.ok(metadataTestHooks.getFigmaPlanCooldownUntil(null) > Date.now());
      requests.length = 0;
      await metadataTestHooks.ensureFigmaQuotaIdentity('synthetic-figma-token');
      assert.deepEqual(apiOnly(requests), []);
      assert.equal(metadataTestHooks.getFigmaRateLimitPolicy().identity, null);
    });
  });

  schedulerTest('Sol R11: a failed poll preserves the dead-link warning on a recently read file', { timeout: 30000 }, async () => {
    let dead = false;
    await withRealParserProject('Sol R11 persists dead link', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (dead && endpoint.startsWith('/v1/files/' + key)) return apiResponse(404, {});
        return null;
      },
    }, async ({ key, projectId, activationToken, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.ok(await readSucceeded(projectId), 'setup: a recent complete row exists');
      dead = true;
      try {
        await atLaterTime(MINUTE, async () => {
          await connectAstra();
          assert.equal(trackedRow(projectId).statusReason, 'figma-connection-invalid', 'setup: reconnect marked the dead file');
          requests.length = 0;
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
          assert.deepEqual(fileRequestsFor(requests, key), ['/v1/files/' + key + '/meta', '/v1/files/' + key + '?depth=1']);
          assert.equal(trackedRow(projectId).statusReason, 'figma-connection-invalid');
          assert.equal(trackedRow(projectId).failureCategory, 'connection');
        });
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Sol R11: Package joining a background read can use its manual allowance', { timeout: 30000 }, async () => {
    let holdDocument = false;
    let release;
    const documentGate = new Promise(resolve => { release = resolve; });
    await withRealParserProject('Sol R11 package joins live read', {
      async respond(endpoint, { key, api }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === '/v1/files/' + key) {
          if (holdDocument) await documentGate;
          return apiResponse(200, {
            version: api.version,
            document: { id: '0:0', type: 'DOCUMENT', children: [
              { id: '1:1', type: 'CANVAS', name: 'Page', children: [
                { id: '2:1', type: 'FRAME', name: 'Export', exportSettings: [{ format: 'PNG' }] },
              ] },
            ] },
          });
        }
        if (endpoint.startsWith('/v1/images/' + key + '?')) {
          return apiResponse(200, { images: { '2:1': 'https://cdn.figma.test/render.png' } });
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, scheduler, requests, api }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.ok(await readSucceeded(projectId), 'setup: earlier version complete');
      api.version = '8';
      await withFrozenClock(async () => {
        const reserve = leaveOneAboveReserve(scheduler);
        const documentEndpoint = '/v1/files/' + key;
        const renderPrefix = '/v1/images/' + key + '?';
        requests.length = 0;
        holdDocument = true;
        const automatic = metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
        let packaging;
        try {
          assert.ok(await waitFor(() => requests.includes(documentEndpoint)), 'setup: automatic document is in flight');
          assert.equal(scheduler.available(1, 'pro'), reserve);
          packaging = callIpcRaw('projects:pre-package-scan', projectId);
          assert.ok(await waitFor(() => metadataTestHooks.hasJoinedPackageFigmaReadForSolR11(projectId)),
            'setup: Package joined before the render decision');
          release();
          const result = await packaging;
          assert.deepEqual({ error: result.error, renders: requests.filter(endpoint => endpoint.startsWith(renderPrefix)).length },
            { error: undefined, renders: 1 });
        } finally {
          release();
          await Promise.allSettled([automatic, packaging]);
        }
      }, 10 * MINUTE);
    });
  });

  schedulerTest('Sol R11: an identity-wide wait stops the next team discovery send', { timeout: 30000 }, async () => {
    const team = 'SOLR11TEAM';
    await withRealParserProject('Sol R11 team dispatch', {
      respond(endpoint) {
        if (endpoint === '/v1/teams/' + team) {
          metadataTestHooks.handleFigmaApiRequest({ tier: 3, status: 429, retryAfterMs: 120_000 });
          return apiResponse(200, { name: 'Synthetic team' });
        }
        return apiResponse(200, { projects: [] });
      },
    }, async ({ requests }) => {
      const { FigmaParser } = require('../parsers/figma');
      const result = await new FigmaParser().discoverRecentFiles({
        token: 'synthetic-figma-token',
        teamIds: [team],
        dispatchGate: metadataTestHooks.createFigmaBackgroundDispatchGate({ trigger: 'timer' }),
      });
      assert.deepEqual(apiOnly(requests), ['/v1/teams/' + team]);
      assert.ok(result.retryAfterMs > 0);
    });
  });

  schedulerTest('PR-7: the app\'s scheduler is registered by Figma polling and leaves nothing behind', () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    assert.equal(typeof scheduler.register, 'function');
    assert.equal(scheduler.size, 0);
    assert.equal(scheduler.timerArmed, false);
  });
}
