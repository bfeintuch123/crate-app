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
  '  getFigmaMonthlyTier1Left, isFigmaTier1Capped, getFigmaPollVersionCost, getFigmaRateLimitRetryAt,\n' +
  '  beginFigmaUserInitiatedRead, updateFigmaRequestState, clearFigmaRequestState,\n' +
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
    h.scheduler.charge(3, FIGMA_RATE_LIMITS.perMinute.low[3] - 1);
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
    const lowRates = FIGMA_RATE_LIMITS.perMinute.low;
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
    for (const id of ['p1', 'p2']) {
      // Simulate the old token's stranding.
      h.scheduler.entry(id);
    }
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

  schedulerTest('P1: the rate table is Figma\'s published one, per seat and plan, with a conservative fallback', () => {
    const table = FIGMA_RATE_LIMITS.perMinute;
    assert.deepEqual({ ...table.high.starter }, { 1: 10, 2: 25, 3: 50 });
    assert.deepEqual({ ...table.high.pro }, { 1: 15, 2: 50, 3: 100 });
    assert.deepEqual({ ...table.high.org }, { 1: 20, 2: 100, 3: 150 });
    assert.deepEqual({ ...table.high.enterprise }, { 1: 20, 2: 100, 3: 150 });
    assert.deepEqual({ ...table.low }, { 1: 1, 2: 5, 3: 10 });
    assert.deepEqual({ ...table.fallback }, { 1: 6, 2: 10, 3: 20 });
    assert.deepEqual({ ...FIGMA_RATE_LIMITS.monthlyTier1 }, { starter: 6, view: 20 });
    assert.equal(getFigmaRatesPerMinute('high', 'pro'), table.high.pro);
    assert.equal(getFigmaRatesPerMinute('high', null), table.fallback, 'a known seat but unknown plan uses the fallback');
    assert.equal(getFigmaRatesPerMinute(null, 'org'), table.fallback, 'an unknown seat uses the fallback');
    assert.equal(getFigmaRatesPerMinute('low', 'org'), table.low);
  });

  schedulerTest('P1: every endpoint maps to its tier (the render fallback /v1/images is tier 1)', () => {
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

  // A synthetic project read by the real parser against a mocked Figma API.
  async function withRealParserProject(name, apiHeaders, work) {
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
    const synthetic = await createSyntheticFigmaScanProject(name, 'entire-file');
    const key = synthetic.fileKey;
    const document = { version: '7', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'Page', children: [
      { id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'img-hero' }] },
    ] }] } };
    testFetchHandler = async (rawUrl) => {
      const url = new URL(rawUrl);
      const endpoint = `${url.pathname}${url.search}`;
      requests.push(endpoint);
      const headers = apiHeaders(endpoint);
      if (url.hostname !== 'api.figma.com') return syntheticFigmaAssetResponse(true);
      if (endpoint === `/v1/files/${key}/meta`) return apiResponse(200, { file: { name: 'F', version: api.version, last_touched_at: '2026-12-01T10:00:00Z' } }, headers);
      if (endpoint === `/v1/files/${key}`) return apiResponse(200, document, headers);
      if (endpoint === `/v1/files/${key}/images`) return apiResponse(200, { meta: { images: { 'img-hero': 'https://cdn.figma.test/hero.png' } } }, headers);
      return apiResponse(404, {}, headers);
    };
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    try {
      storeInstance.delete && storeInstance.delete('figmaRateLimitPolicy');
      metadataTestHooks.clearFigmaRequestState();
      scheduler.resetBudget();
      return await work({ ...synthetic, key, requests, scheduler, api });
    } finally {
      configureFigmaStreamReaderLauncher(null);
      testFetchHandler = previousFetchHandler;
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
      storeInstance.delete && storeInstance.delete('figmaRateLimitPolicy');
      metadataTestHooks.clearFigmaRequestState();
      scheduler.resetBudget();
    }
  }

  schedulerTest('M2/P1: every request is charged to its tier and plan; the plan and seat are learned from the headers', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 wiring charges', () => ({ 'X-Figma-Plan-Tier': 'pro', 'X-Figma-Rate-Limit-Type': 'high' }), async ({ projectId, activationToken, key, requests, scheduler }) => {
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.deepEqual(requests.filter(r => r.startsWith('/v1/')), [`/v1/files/${key}/meta`, `/v1/files/${key}`, `/v1/files/${key}/images`]);
      const policy = metadataTestHooks.getFigmaRateLimitPolicy();
      assert.equal(policy.filePlans[key], 'pro', 'the plan of the file is learned (Fable R9 wiring: seat and plan)');
      assert.equal(policy.seat, 'high');
      const pro = getFigmaRatesPerMinute('high', 'pro');
      // The /meta request was made before the plan was known (fallback
      // bucket); the document and image map count against the pro buckets.
      assert.ok(pro[1] - scheduler.available(1, 'pro') > 0.9, 'the document read is charged to tier 1 (Fable R2/R4)');
      assert.ok(pro[2] - scheduler.available(2, 'pro') > 0.9, 'the image map is charged to tier 2');
      assert.ok(scheduler.capacity(1, 'pro') === pro[1], 'the app scheduler uses the learned seat (Fable R9)');
      assert.equal(policy.monthly.counts.pro, 1, 'one tier 1 request this month');
      const cost = metadataTestHooks.getFigmaPollVersionCost(projectId);
      assert.deepEqual(cost, { tier: 3, count: 1, plan: 'pro' }, 'version cost (Fable R7)');
    });
  });

  schedulerTest('P2: a Starter plan header puts the file in monthly-capped mode: timers never read it, the budget warns and fails closed', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 wiring starter', () => ({ 'X-Figma-Plan-Tier': 'starter', 'X-Figma-Rate-Limit-Type': 'high' }), async ({ projectId, activationToken, key, requests, api }) => {
      // The first read reveals the plan.
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(metadataTestHooks.isFigmaTier1Capped(key), true);
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left(key), FIGMA_RATE_LIMITS.monthlyTier1.starter - 1);
      // A timer poll on a file that changed, past its pace and with budget
      // left, still sends no tier 1 request: the file is capped.
      requests.length = 0;
      const policy = metadataTestHooks.getFigmaRateLimitPolicy();
      policy.monthly.counts.starter = 3;
      metadataTestHooks.setFigmaRateLimitPolicy(policy);
      api.version = '8';
      const realNow = Date.now;
      Date.now = () => realNow() + 10 * MINUTE;
      try {
        await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'timer');
      } finally {
        Date.now = realNow;
      }
      assert.equal(requests.includes(`/v1/files/${key}/meta`), true, 'the timer checked the version');
      assert.equal(requests.includes(`/v1/files/${key}`), false, 'a timer never spends tier 1 on a capped file');
      api.version = '9';
      // Scan Now reads, and warns: 6 - 4 = 2 left.
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(requests.includes(`/v1/files/${key}`), true);
      let tracked = storeInstance.data.projects.find(item => item.id === projectId).figmaSession.trackedFiles[0];
      assert.match(tracked.warning || '', /^2 full reads of this Figma file are left this month/);
      // Used up: Scan Now sends nothing and fails closed with the reset date.
      const used = metadataTestHooks.getFigmaRateLimitPolicy();
      used.monthly.counts.starter = FIGMA_RATE_LIMITS.monthlyTier1.starter;
      metadataTestHooks.setFigmaRateLimitPolicy(used);
      requests.length = 0;
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
      assert.equal(requests.includes(`/v1/files/${key}`), false, 'nothing is sent once the monthly budget is used up');
      tracked = storeInstance.data.projects.find(item => item.id === projectId).figmaSession.trackedFiles[0];
      assert.equal(tracked.fileFetchStatus, 'failed');
      assert.match(tracked.warning || '', /monthly limit of full reads for this file is used up\. Crate can read it after [A-Z][a-z]+ \d+\./);
    });
  });

  schedulerTest('P2: the monthly count persists (a restart reads it back) and starts over at the month boundary', () => {
    try {
      storeInstance.delete('figmaRateLimitPolicy');
      metadataTestHooks.updateFigmaRequestState({ rateLimitType: 'low' });
      for (let index = 0; index < 4; index++) metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'MONTHKEY', status: 200 });
      const stored = JSON.parse(JSON.stringify(storeInstance.get('figmaRateLimitPolicy')));
      assert.equal(stored.monthly.counts.view, 4, 'persisted in the store');
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left('MONTHKEY'), FIGMA_RATE_LIMITS.monthlyTier1.view - 4);
      // Last month's count does not carry over.
      stored.monthly.month = '2000-01';
      storeInstance.set('figmaRateLimitPolicy', stored);
      assert.equal(metadataTestHooks.getFigmaMonthlyTier1Left('MONTHKEY'), FIGMA_RATE_LIMITS.monthlyTier1.view);
    } finally {
      storeInstance.delete('figmaRateLimitPolicy');
      metadataTestHooks.clearFigmaRequestState();
    }
  });

  schedulerTest('P3: a 429 records a cooldown that holds polls and the package scan (fail closed) for that plan', { timeout: 20000 }, async () => {
    await withRealParserProject('PR-7 wiring cooldown', () => ({ 'X-Figma-Plan-Tier': 'pro' }), async ({ projectId, key }) => {
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: key, status: 200, planTier: 'pro' });
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: key, status: 429, retryAfterMs: 10 * MINUTE });
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      const retryAt = metadataTestHooks.getFigmaRateLimitRetryAt(projectId, project);
      assert.ok(retryAt >= Date.now() + 9 * MINUTE, 'the app\'s retry time includes the plan cooldown (Fable R8)');
      const scan = await callIpcRaw('projects:pre-package-scan', projectId);
      assert.ok(scan && scan.error, 'the package scan fails closed during the cooldown');
    });
  });

  schedulerTest('P4: the same Figma identity keeps its cooldowns and monthly counts; another identity starts over', () => {
    try {
      storeInstance.delete('figmaRateLimitPolicy');
      let adopted = metadataTestHooks.adoptFigmaIdentity('aaaaaaaaaaaaaaa1');
      assert.equal(adopted.same, false);
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 200, planTier: 'starter', rateLimitType: 'high' });
      metadataTestHooks.handleFigmaApiRequest({ tier: 1, fileKey: 'IDKEY', status: 429, retryAfterMs: 5 * MINUTE });
      adopted = metadataTestHooks.adoptFigmaIdentity('aaaaaaaaaaaaaaa1');
      assert.equal(adopted.same, true);
      assert.equal(adopted.seat, 'high');
      let policy = metadataTestHooks.getFigmaRateLimitPolicy();
      assert.ok(policy.cooldowns.starter > Date.now(), 'the cooldown is kept');
      assert.equal(policy.monthly.counts.starter, 2);
      const stored = JSON.stringify(storeInstance.get('figmaRateLimitPolicy'));
      assert.match(JSON.parse(stored).identity, /^[0-9a-f]{16}$/, 'only a digest of the user id is stored');
      adopted = metadataTestHooks.adoptFigmaIdentity('aaaaaaaaaaaaaaa2');
      assert.equal(adopted.same, false);
      policy = metadataTestHooks.getFigmaRateLimitPolicy();
      assert.deepEqual(policy.cooldowns, {});
      assert.deepEqual(policy.monthly.counts, {});
      assert.equal(policy.filePlans.IDKEY, 'starter', 'file plans are facts about files and are kept');
      assert.equal(metadataTestHooks.adoptFigmaIdentity(null).same, false, 'an unknown identity starts over');
    } finally {
      storeInstance.delete('figmaRateLimitPolicy');
      metadataTestHooks.clearFigmaRequestState();
    }
  });

  // The read stage: a timer read reserves tier 1 and tier 2 or waits;
  // Scan Now, a link change and the first scan never wait.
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

  schedulerTest('PR-7: a timer read waits for the shared budget, its reserve and user reads; Scan Now, a link change and the first scan never wait', { timeout: 20000 }, async () => {
    const scheduler = metadataTestHooks.getFigmaRequestSchedulerForTest();
    const realNow = Date.now;
    try {
      await withDecidingFigmaParser(async ({ decisions, setVersion }) => {
        const synthetic = await createSyntheticFigmaScanProject('PR-7 budget');
        const { projectId, activationToken } = synthetic;
        scheduler.resetBudget();
        scheduler.charge(1, 50);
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
        scheduler.charge(2, getFigmaRatesPerMinute(null, null)[2] - reserve[2]);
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
