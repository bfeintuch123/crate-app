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
replaceExactlyOnce('  captureProjectOperation,\n  runScanOnOpen',
  '  createFigmaRequestScheduler, isFigmaPollResultActive, FIGMA_RATE_LIMITS, getFigmaRatesPerMinute,\n' +
  '  getFigmaRateLimitPolicy, setFigmaRateLimitPolicy, handleFigmaApiRequest, adoptFigmaIdentity,\n' +
  '  getFigmaMonthlyTier1Left, getFigmaTier1Mode, getFigmaPollVersionCost, getFigmaRateLimitRetryAt,\n' +
  '  getFigmaMonthlyEstimateNote, getFigmaPlanCooldownUntil, getFigmaSeat, formatFigmaWaitEnd,\n' +
  '  beginFigmaUserInitiatedRead, updateFigmaRequestState, clearFigmaRequestState,\n' +
  '  figmaUserReadsInFlightForTest() { return figmaUserInitiatedReads; },\n' +
  '  getFigmaRequestSchedulerForTest() { return figmaRequestScheduler; },\n' +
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
    h.scheduler.onConnectionChange({ keepBudget: true, dueAtFor: () => stranded });
    for (const id of ['p1', 'p2']) {
      assert.equal(h.scheduler.entry(id).intervalMs, 60_000);
      assert.ok(h.scheduler.entry(id).nextDueAt >= stranded, 'the same identity keeps the server cooldown');
    }
    // Another identity: no cooldown, due at the base interval, new budget.
    h.scheduler.charge(3, 100);
    h.scheduler.onConnectionChange({ keepBudget: false, dueAtFor: () => cooldownUntil });
    for (const id of ['p1', 'p2']) {
      const due = h.scheduler.entry(id).nextDueAt - h.now;
      assert.ok(due >= 54_000 && due <= 66_000, `due in ${due} ms`);
    }
    assert.ok(h.scheduler.available(3) > 0, 'another identity starts a new budget');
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

  // The policy as a genuine 429 would have left it (tests set it directly).
  function learnPolicy({ seat = null, plans = {}, cooldowns = {}, files = {} } = {}) {
    const policy = metadataTestHooks.getFigmaRateLimitPolicy();
    const now = Date.now();
    if (seat) {
      policy.seat = seat;
      policy.seatLearnedAt = now;
    }
    for (const [fileKey, plan] of Object.entries(plans)) policy.filePlans[fileKey] = { plan, at: now };
    Object.assign(policy.cooldowns, cooldowns);
    Object.assign(policy.monthly.files, files);
    metadataTestHooks.setFigmaRateLimitPolicy(policy);
  }

  function resetPolicyState(scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest()) {
    if (storeInstance.delete) storeInstance.delete('figmaRateLimitPolicy');
    metadataTestHooks.clearFigmaRequestState();
    scheduler.resetBudget();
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
      assert.deepEqual(policy.filePlans, {}, 'no plan is learned from a successful response');
      assert.equal(policy.seat, null, 'no seat is learned from a successful response or a file role');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
      const fallback = getFigmaRatesPerMinute(null, null);
      assert.ok(fallback[1] - scheduler.available(1, null) > 0.9, 'the document read is charged to tier 1 (Fable R2/R4)');
      assert.ok(fallback[2] - scheduler.available(2, null) > 1.9, 'the image map and /meta are charged to tier 2');
      assert.ok(fallback[3] - scheduler.available(3, null) > 0.9, '/meta is charged to tier 3');
      assert.equal(policy.monthly.files[key], 1, 'one tier 1 request this month, for this file');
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
      assert.equal(policy.filePlans[key] && policy.filePlans[key].plan, 'starter');
      assert.equal(policy.seat, 'low');
      assert.equal(metadataTestHooks.getFigmaSeat(), 'low', 'the seat Crate paces by (Fable R9)');
      assert.ok(policy.cooldowns.starter > Date.now() + 100_000 && policy.cooldowns.starter <= Date.now() + 121_000);
      assert.equal(policy.monthly.files[key], undefined, 'a refused request is not counted');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'capped');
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
      learnPolicy({ seat: 'low' });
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

  schedulerTest('B4 + PAT scope: per plan of the file, the tighter monthly estimate; counts move with a plan learned later', () => {
    const { handleFigmaApiRequest, getFigmaMonthlyTier1Left } = metadataTestHooks;
    try {
      resetPolicyState();
      learnPolicy({ seat: 'low', plans: { STARTERKEY: 'starter', PROKEY: 'pro' } });
      for (let index = 0; index < 4; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'STARTERKEY', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('STARTERKEY'), 2, 'a View seat on a Starter file: 6, not 20 (Neon B4)');
      assert.equal(getFigmaMonthlyTier1Left('PROKEY'), 20, 'another plan has its own budget');
      for (let index = 0; index < 3; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'PROKEY', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('PROKEY'), 17);
      assert.equal(getFigmaMonthlyTier1Left('STARTERKEY'), 2);
      // Requests before a plan is known count once it is (Neon M4).
      resetPolicyState();
      for (let index = 0; index < 5; index++) handleFigmaApiRequest({ tier: 1, fileKey: 'LATERKEY', status: 200 });
      assert.equal(getFigmaMonthlyTier1Left('LATERKEY'), null, 'no estimate applies yet');
      handleFigmaApiRequest({ tier: 1, fileKey: 'LATERKEY', status: 429, planTier: 'starter', retryAfterMs: 1000 });
      assert.equal(getFigmaMonthlyTier1Left('LATERKEY'), 1);
      // A request that never reached Figma is not counted.
      handleFigmaApiRequest({ tier: 1, fileKey: 'OFFLINEKEY', status: 0 });
      assert.equal(metadataTestHooks.getFigmaRateLimitPolicy().monthly.files.OFFLINEKEY, undefined);
      // Persisted, and last month's count does not carry over.
      const stored = JSON.parse(JSON.stringify(storeInstance.get('figmaRateLimitPolicy')));
      assert.equal(stored.monthly.files.LATERKEY, 5);
      stored.monthly.month = '2000-01';
      storeInstance.set('figmaRateLimitPolicy', stored);
      assert.equal(getFigmaMonthlyTier1Left('LATERKEY'), 6);
    } finally {
      resetPolicyState();
    }
  });

  schedulerTest('F7/M3: the monthly note is Crate\'s estimate; at 0 Scan Now still tries; a note is added to another warning', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 r2 estimate', {}, async ({ projectId, activationToken, key, requests, api }) => {
      learnPolicy({ plans: { [key]: 'starter' }, files: { [key]: 4 } });
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(trackedRow(projectId).warning,
        "About 1 full Figma read is left this month for files on this Figma plan (Crate's estimate; Figma may allow fewer).");
      learnPolicy({ files: { [key]: FIGMA_RATE_LIMITS.monthlyTier1.starter } });
      api.version = '9';
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(apiOnly(requests).includes(`/v1/files/${key}`), true, 'Scan Now still tries at Crate\'s estimate of 0');
      assert.equal(trackedRow(projectId).warning,
        "Crate's estimate of Figma's monthly limit for full reads of files on this plan is used up. Scan Now can still try; Figma will refuse if the limit is reached.");
      assert.equal(metadataTestHooks.getFigmaMonthlyEstimateNote('NOPLANKEY'), null, 'no note without a monthly estimate');
    });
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
      const before = JSON.stringify(storeInstance.get('figmaRateLimitPolicy'));
      const tier3 = scheduler.available(3, null);
      testFetchHandler = async () => apiResponse(429, {}, { 'Retry-After': '3600', 'X-Figma-Rate-Limit-Type': 'low', 'X-Figma-Plan-Tier': 'starter' });
      const refused = await new FigmaParser().verifyTokenCandidate('candidate-token');
      assert.equal(refused.valid, false);
      assert.equal(JSON.stringify(storeInstance.get('figmaRateLimitPolicy')), before, 'no seat, plan or cooldown from a candidate');
      assert.ok(Math.abs(scheduler.available(3, null) - tier3) < 0.01, 'and nothing charged');
      testFetchHandler = async () => apiResponse(200, { id: '123456789' }, { 'X-Figma-Rate-Limit-Type': 'low' });
      const accepted = await new FigmaParser().verifyTokenCandidate('candidate-token');
      assert.match(accepted.identity, /^[0-9a-f]{16}$/);
      assert.equal(JSON.stringify(storeInstance.get('figmaRateLimitPolicy')), before);
    } finally {
      testFetchHandler = previousFetchHandler;
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('P4 + F2/F3: the same identity keeps everything it learned; another starts with nothing; nothing stays for an unknown one', () => {
    const { adoptFigmaIdentity, handleFigmaApiRequest, getFigmaRateLimitPolicy } = metadataTestHooks;
    try {
      resetPolicyState();
      assert.equal(adoptFigmaIdentity('aaaaaaaaaaaaaaa1').same, false);
      handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 200 });
      handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 429, retryAfterMs: 5 * MINUTE, planTier: 'starter', rateLimitType: 'low' });
      assert.equal(adoptFigmaIdentity('aaaaaaaaaaaaaaa1').same, true);
      let policy = getFigmaRateLimitPolicy();
      assert.equal(metadataTestHooks.getFigmaSeat(), 'low', 'the seat is kept (X4)');
      assert.equal(policy.filePlans.IDKEY.plan, 'starter');
      assert.ok(policy.cooldowns.starter > Date.now(), 'the cooldown is kept');
      assert.equal(policy.monthly.files.IDKEY, 1);
      assert.match(storeInstance.get('figmaRateLimitPolicy').identity, /^[0-9a-f]{16}$/, 'only a digest is stored');
      assert.equal(adoptFigmaIdentity('aaaaaaaaaaaaaaa2').same, false);
      policy = getFigmaRateLimitPolicy();
      assert.deepEqual([policy.seat, policy.filePlans, policy.cooldowns, policy.monthly.files], [null, {}, {}, {}],
        'the capped state belongs to the identity that received the 429');
      assert.equal(adoptFigmaIdentity(null).same, false);
      assert.equal(storeInstance.get('figmaRateLimitPolicy', null), null, 'nothing is stored for an unknown identity');
      // F3: a learned seat and plan expire after 30 days (unless a cooldown for the plan still runs).
      learnPolicy({ seat: 'low', plans: { OLDKEY: 'starter' } });
      const old = JSON.parse(JSON.stringify(storeInstance.get('figmaRateLimitPolicy')));
      old.seatLearnedAt -= FIGMA_RATE_LIMITS.learnedStateMaxAgeMs;
      old.filePlans.OLDKEY.at -= FIGMA_RATE_LIMITS.learnedStateMaxAgeMs;
      storeInstance.set('figmaRateLimitPolicy', old);
      policy = getFigmaRateLimitPolicy();
      assert.equal(policy.seat, null);
      assert.deepEqual(policy.filePlans, {});
      old.cooldowns = { starter: Date.now() + MINUTE };
      storeInstance.set('figmaRateLimitPolicy', old);
      assert.equal(getFigmaRateLimitPolicy().filePlans.OLDKEY.plan, 'starter', 'kept while its cooldown runs');
    } finally {
      resetPolicyState();
    }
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

  schedulerTest('PR-7: a timer read waits for the shared budget, its reserve and user reads; Scan Now, a link change and the first scan never wait', { timeout: 20000 }, async () => {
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
      });
    } finally {
      Date.now = realNow;
      resetPolicyState(scheduler);
    }
  });

  schedulerTest('Fable F7: the monthly note is added to a note the row already has', { timeout: 20000 }, async () => {
    await withDecidingFigmaParser(async ({ setReadWarning }) => {
      const { projectId, activationToken, fileKey } = await createSyntheticFigmaScanProject('PR-7 r2 two notes');
      resetPolicyState();
      try {
        learnPolicy({ plans: { [fileKey]: 'starter' }, files: { [fileKey]: 4 } });
        setReadWarning('Crate found no exportable image assets on that page.');
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
        assert.equal(trackedRow(projectId).warning,
          "Crate found no exportable image assets on that page. About 2 full Figma reads are left this month for files on this Figma plan (Crate's estimate; Figma may allow fewer).");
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

  schedulerTest('PR-7: the app\'s scheduler is registered by Figma polling and leaves nothing behind', () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    assert.equal(typeof scheduler.register, 'function');
    assert.equal(scheduler.size, 0);
    assert.equal(scheduler.timerArmed, false);
  });
}
