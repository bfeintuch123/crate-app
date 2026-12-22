'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  parseOptions, profilesFor, summarize, compare, formatReport, revisions, readSource, candidateSource,
} = require('../scripts/mac-cpu-simulation');
const { createFixture, openWatcher } = require('../scripts/mac-cpu/watch');
const { openRenderer } = require('../scripts/mac-cpu/renderer');
const { pageControls } = require('./asset-controls-cdp-helper');
const { filterSource } = require('../scripts/mac-cpu/swift');

const localSource = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const timing = n => ({ cpuMs: n, wallMs: n + 1 });

test('simulation always includes a single host control and uses one score scale', () => {
  const all = parseOptions(['--profiles=all', '--files=10000', '--runs=3', '--json']);
  assert.equal(all.profiles[0], 'host');
  assert.equal(new Set(all.profiles).size, 16);
  assert.equal(all.files, 10000);
  assert.equal(all.runs, 3);
  assert.equal(all.json, true);
  const profiles = profilesFor(all.profiles, 'Apple M5 Pro');
  assert.equal(profiles[0].rate, 1);
  for (const profile of profiles.slice(1)) {
    assert.ok(profile.rate > 1);
    assert.equal(profile.rate, 3680 / profile.score);
  }
  assert.equal(profilesFor(['m1'], 'Apple M5')[0].rate, 3651 / 2165);
  assert.deepEqual(parseOptions(['--profiles=intel-i5,host,m1']).profiles, ['host', 'intel-i5', 'm1']);
  assert.deepEqual(parseOptions(['--profiles=host']).profiles, ['host']);
  assert.deepEqual(parseOptions(['--only=watcher,swift']).only, ['watcher', 'swift']);
  assert.equal(parseOptions([]).runs, 5);
  assert.ok(parseOptions([]).profiles.includes('m1-max'));
});

test('invalid, excessive, duplicated or ambiguous workloads fail before execution', () => {
  for (const option of ['--files=0', '--files=127', '--files=10001', '--files=1e3', '--files=12.5',
    '--runs=4', '--runs=0', '--runs=11', '--profiles=all,m1', '--profiles=', '--profiles=m0',
    '--profiles=m1,m1', '--profiles=__proto__', '--only=renderer,', '--only=unknown',
    '--json=true', '--json=', '--only=watcher=something', '--pid=10', '--output=/tmp/unsafe']) {
    assert.throws(() => parseOptions([option]), Error);
  }
  assert.throws(() => parseOptions(['--runs=5', '--runs=7']), /Duplicate/);
});

test('only an explicitly hash-verified main.js can override the pinned watcher', () => {
  const source = localSource('main.js');
  const sha = createHash('sha256').update(source).digest('hex');
  const flag = '--watcher-sha256=' + sha;
  const overlay = candidateSource(file => 'pinned/' + file, sha);
  assert.ok(overlay('main.js') === source);
  assert.equal(overlay('parsers/sqlite-store.js'), 'pinned/parsers/sqlite-store.js');
  assert.throws(() => candidateSource(localSource, '0'.repeat(64)), /SHA-256 mismatch/);
  assert.equal(parseOptions([flag]).watcherSha256, sha);
  assert.deepEqual(parseOptions([flag, '--compare-changes']).only, ['watcher']);
  assert.equal(parseOptions([]).watcherSha256, undefined);
  for (const args of [['--compare-changes'], ['--watcher-sha256=../main.js'], [flag.slice(0, -1)],
    [flag + 'a'], [flag, flag], [flag, '--only=swift'], [flag, '--compare-changes', '--only=all']]) {
    assert.throws(() => parseOptions(args), Error);
  }
});

test('paired new-file checks rewarm the index and report misses separately from backoff', async () => {
  const events = [];
  const watcher = await compare(key => ({
    sample: rate => { events.push([key, 'warm', rate]); },
    verifyChanges: rate => {
      events.push([key, 'change', rate]);
      const before = key === 'before';
      const change = { ...timing(before ? 5000 : 500), realpaths: before ? 7000 : 1000, repeatRealpaths: 1 };
      return { inventory: { ...change, exceededInterval: before }, spotlight: { ...change, overdue: before } };
    },
    close: () => events.push([key, 'close']),
  }), [{ rate: 3 }], 3, true);
  assert.equal(events.length, 18);
  for (const [i, key] of ['after', 'before', 'before', 'after', 'after', 'before', 'before', 'after'].entries()) {
    assert.deepEqual(events.slice(i * 2, i * 2 + 2), [[key, 'warm', 1], [key, 'change', 3]]);
  }
  assert.equal(watcher.rows[0].inventory.wallMs.wins, 3);
  assert.equal(watcher.rows[0].spotlight.samples.length, 3);
  const text = formatReport({
    host: { platform: 'linux', arch: 'x64', node: 'v22' }, scope: 'Relative stress only',
    profiles: [{ name: 'intel-i5', rate: 3 }], runs: 3, files: 1000, watcherSha256: 'a'.repeat(64),
    results: { watcher: { ...watcher, compareChanges: true } }, skipped: { renderer: 'not requested', swift: 'not requested' },
  });
  assert.match(text, /3143797\+main-aaaaaaaaaaaa/);
  assert.match(text, /inventory .*misses 3 -> 0 .*backoffs 0 -> 0/);
  assert.match(text, /spotlight .*misses 0 -> 0 .*backoffs 3 -> 0/);
  assert.match(text, /paths incl. repeat 7001 -> 1001/);
});

test('paired medians ignore outliers, count wins by pair and reject partial measurements', () => {
  const samples = [[20, 10], [30, 900], [10, 5]].map(([before, after]) => ({
    before: timing(before), after: timing(after),
  }));
  const row = summarize(samples, 3);
  assert.deepEqual(row.cpuMs, { before: 20, after: 10, wins: 2 });
  assert.deepEqual(row.wallMs, { before: 21, after: 11, wins: 2 });
  assert.throws(() => summarize(samples, 5), /invalid/);
  assert.throws(() => summarize([], 0), /invalid/);
  assert.throws(() => summarize([null], 1), /invalid/);
  for (const bad of [0, -1, NaN, Infinity, null, undefined, '1']) {
    assert.throws(() => summarize([{ before: timing(bad), after: timing(1) }], 1), /invalid/);
    assert.throws(() => summarize([{ before: timing(1), after: { cpuMs: 1, wallMs: bad } }], 1), /invalid/);
  }
  assert.throws(() => summarize([{ before: timing(1) }], 1), /invalid/);
});

test('one warm-up per profile is discarded, pair order alternates and both sides close', async () => {
  const order = [];
  const result = await compare(async key => ({
    sample: async rate => { order.push([key, rate]); return timing(order.length); },
    close: () => order.push(['closed', key]),
  }), [{ rate: 1 }, { rate: 3 }], 3);
  assert.deepEqual(result.rows.map(row => row.samples.length), [3, 3]);
  assert.equal(result.rows[0].samples[0].before.cpuMs, 3);
  assert.equal(result.rows[1].samples[0].before.cpuMs, 11);
  assert.deepEqual(order.slice(2, 6), [['before', 1], ['after', 1], ['after', 1], ['before', 1]]);
  assert.deepEqual(order.slice(14), [['before', 3], ['after', 3], ['closed', 'after'], ['closed', 'before']]);
});

test('errors at setup, during work or when closing still release owned resources', async () => {
  for (const failure of ['setup', 'sample', 'close']) {
    const closed = [];
    const open = async key => {
      const check = step => { if (key === 'after' && step === failure) throw new Error(step); };
      check('setup');
      return {
        sample: () => { check('sample'); return timing(1); },
        close: () => { closed.push(key); check('close'); },
      };
    };
    await assert.rejects(compare(open, [{ rate: 1 }], 3), new RegExp(failure));
    assert.deepEqual(closed, failure === 'setup' ? ['before'] : ['after', 'before']);
  }
});

test('text distinguishes host CPU, stress wall time, weak evidence and skipped lanes', () => {
  const row = summarize(Array.from({ length: 3 }, () => ({ before: timing(1), after: timing(2) })), 3);
  const text = formatReport({
    host: { platform: 'linux', arch: 'x64', node: 'v22' }, scope: 'Relative stress only',
    profiles: profilesFor(['host', 'intel-i5'], null), runs: 3, files: 128,
    results: { swift: { rows: [row, row] } }, skipped: { watcher: 'not requested', renderer: 'Chrome unavailable' },
  });
  assert.match(text, /host +1.00x cpuMs/);
  assert.match(text, /intel-i5 +3.25x wallMs/);
  assert.match(text, /improvement unconfirmed/);
  assert.match(text, /renderer skipped \(Chrome unavailable\)/);
  assert.doesNotMatch(text, /\bPASS\b/);
});

test('missing Git objects cannot silently substitute working tree files', () => {
  assert.match(revisions.before, /^[0-9a-f]{40}$/);
  assert.match(revisions.after, /^[0-9a-f]{40}$/);
  assert.notEqual(revisions.before, revisions.after);
  const missing = readSource('0'.repeat(40));
  assert.throws(() => missing('main.js'), /Missing local source/);
});

test('Chrome and Electron use a per-page throttle and a real thread CPU clock in milliseconds', async () => {
  const calls = [];
  let metrics = [{ name: 'ThreadTime', value: 0.125 }, { name: 'TaskDuration', value: 1 }];
  const controls = pageControls(async (method, params) => { calls.push([method, params]); return { metrics }; });
  await controls.setCpuSlowdown(2.5);
  const cpu = await controls.startCpuMetrics();
  assert.deepEqual(calls, [
    ['Emulation.setCPUThrottlingRate', { rate: 2.5 }],
    ['Performance.enable', { timeDomain: 'threadTicks' }],
  ]);
  assert.equal(await cpu(), 125);
  metrics = [{ name: 'TaskDuration', value: 1 }];
  await assert.rejects(cpu(), /clock unavailable/);
});

test('stale, missing, duplicated or failed background refresh work cannot look fast', async () => {
  let closed = 0, ticks = 1;
  let sample = { current: true, errors: 0, workspace: 0, targeted: 0, summaries: 1, hiddenReads: 0, wallMs: 2 };
  const page = {
    evaluate: async expr => expr === 'startFixture()'
      ? { visible: true, animation: 'none', blur: 'none' } : { ...sample },
    emulateReducedMotion: async () => {}, setCpuSlowdown: async () => {},
    startCpuMetrics: async () => async () => ticks++,
    close: async () => { closed++; },
  };
  const renderer = await openRenderer('fixture', 128, true, async () => page);
  try {
    assert.equal((await renderer.sample(1)).cpuMs, 1);
    const good = sample;
    for (const change of [{ current: false }, { errors: 1 }, { workspace: 1 }, { hiddenReads: 1 },
      { summaries: 0 }, { summaries: 2 }, { targeted: 10 }]) {
      sample = { ...good, ...change };
      await assert.rejects(renderer.sample(3), /project state mismatch/);
    }
  } finally { await renderer.close(); }
  await assert.rejects(openRenderer('fixture', 128, false, async () => page), /watching indicator/);
  assert.equal(closed, 2);
});

test('Swift replay isolates the real filter from process enumeration and rejects missing anchors', () => {
  const code = filterSource(localSource, true);
  assert.match(code, /mayMatchExtension\(bytes, suffixes: suffixes\)/);
  assert.match(code, /NSString\).pathExtension/);
  assert.doesNotMatch(code, /proc_(?:pid|list)|runningApps\(|openFiles\(/);
  assert.throws(() => filterSource(() => '', true), /boundaries/);
  assert.throws(() => filterSource(() => '', false), /boundaries/);
});

test('real watcher polls exercise the SQLite cache and still see new assets after warm-up', async () => {
  // Use checked-out sources here so the guarded suite also works with a
  // blob-filtered CI checkout. By default the CLI uses both pinned snapshots.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cpu-test-'));
  const root = fs.realpathSync.native(dir);
  try {
    const fixture = createFixture(root, 128);
    const watcher = openWatcher(localSource, fixture, path.join(root, 'db'));
    try {
      for (const rate of [1, 3]) {
        const cold = await watcher.sample(rate);
        const warm = await watcher.sample(rate);
        assert.ok(cold.reads > 0);
        assert.equal(warm.reads, 0);
        assert.equal(warm.inventories, 10);
        assert.equal(warm.liveApp, 3);
        assert.equal(warm.appQueries, 9);
        assert.equal(warm.spotlight, 3);
        assert.equal(warm.errors, 0);
        assert.ok(warm.realpaths > 0 && warm.realpaths < 128);
        assert.ok(warm.cpuMs > 0 && warm.wallMs > 0);
        if (rate === 1) assert.equal(warm.pacedWaitMs, 0);
        const changes = await watcher.verifyChanges(rate);
        for (const change of [changes.inventory, changes.spotlight]) {
          assert.ok(change.cpuMs > 0 && change.wallMs > 0);
          // One pass over the 128 existing paths plus fixed work for the new
          // observations, scan roots and pending rows. No second full pass.
          assert.ok(change.realpaths >= fixture.files.length);
          assert.ok(change.realpaths <= fixture.files.length + 32, String(change.realpaths));
          assert.ok(change.repeatRealpaths < 10, String(change.repeatRealpaths));
          assert.equal(typeof change.exceededInterval, 'boolean');
          assert.equal(typeof change.overdue, 'boolean');
          if (rate === 1) assert.equal(change.pacedWaitMs, 0);
        }
        assert.ok(!JSON.stringify({ warm, changes }).includes(dir));
      }
    } finally { watcher.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  assert.equal(fs.existsSync(dir), false);
});

test('missing project files do not add lookups to the open-file and Spotlight checks', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cpu-missing-')));
  try {
    const fixture = createFixture(root, 128);
    for (const file of fixture.files.slice(32)) fs.unlinkSync(file.path);
    const watcher = openWatcher(localSource, fixture, path.join(root, 'db'));
    try {
      const { inventory, spotlight } = await watcher.verifyChanges(1);
      // One pass over the paths, a second look at each missing one, and a third before saving.
      for (const change of [inventory, spotlight]) {
        assert.ok(change.realpaths <= 128 + 96 * 2 + 32, String(change.realpaths));
      }
    } finally { watcher.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the compressed change replay honors a real coordinator backoff and rejects duplicate input', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cpu-backoff-')));
  try {
    const fixture = createFixture(root, 128);
    const overdue = file => file === 'main.js'
      ? localSource(file).replace('overdue: elapsedMs > BACKGROUND_WATCHER_BUDGET_MS', 'overdue: true')
      : localSource(file);
    const slow = openWatcher(overdue, fixture, path.join(root, 'slow'));
    try {
      const changes = await slow.verifyChanges(1);
      assert.equal(changes.spotlight.overdue, true);
      assert.equal(slow.counts().spotlight, 2);
    } finally { slow.close(); }
    fixture.added[1] = fixture.added[0];
    const broken = openWatcher(localSource, fixture, path.join(root, 'broken'));
    try { await assert.rejects(broken.verifyChanges(1), /lost or duplicated/); }
    finally { broken.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
