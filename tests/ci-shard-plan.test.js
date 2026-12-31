'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const {
  CHROME_PINNED_FILES,
  buildShardPlan,
  seededShuffle,
  verifyCoverage,
} = require('../scripts/ci-shard-plan');

test('buildShardPlan pins browser tests to shard 1 and balances remaining files across shards', () => {
  const files = [
    'tests/asset-controls-real-browser.test.js',
    'tests/asset-controls-real-browser.part-2.test.js',
    'tests/nested-asset-geometry.test.js',
    'tests/ui-stability-responsive-geometry.test.js',
    'tests/heavy-a.test.js',
    'tests/heavy-b.test.js',
    'tests/heavy-c.test.js',
    'tests/heavy-d.test.js',
    'tests/heavy-e.test.js',
    'tests/light-1.test.js',
    'tests/light-2.test.js',
  ];
  const timings = {
    'tests/asset-controls-real-browser.test.js': 27,
    'tests/asset-controls-real-browser.part-2.test.js': 27,
    'tests/ui-stability-responsive-geometry.test.js': 20,
    'tests/heavy-a.test.js': 60,
    'tests/heavy-b.test.js': 55,
    'tests/heavy-c.test.js': 50,
    'tests/heavy-d.test.js': 45,
    'tests/heavy-e.test.js': 40,
    'tests/light-1.test.js': 5,
    'tests/light-2.test.js': 5,
  };
  const plan = buildShardPlan(files, 5, timings, 'seed-123');
  assert.equal(plan.length, 5);
  for (const chromeFile of CHROME_PINNED_FILES) {
    assert.equal(plan[0].files.includes(chromeFile), true);
    for (let i = 1; i < 5; i += 1) {
      assert.equal(plan[i].files.includes(chromeFile), false);
    }
  }
  const executed = plan.map(entry => ({ ...entry, executed: true }));
  const check = verifyCoverage(files, executed, 5);
  assert.equal(check.ok, true);
  assert.equal(check.totalFiles, files.length);
});

test('buildShardPlan counts a long file that sorts last as running alone at the end', () => {
  // node --test starts files in name order, three at a time. Shard 1 has 20 s of
  // solo + overhead work (8 s browser + 12 s shard-1 overhead), so the 60 s file
  // belongs on shard 2 with few files before it.
  const timings = { 'tests/nested-asset-geometry.test.js': 8, 'tests/z-long.test.js': 60 };
  for (let i = 0; i < 9; i += 1) timings[`tests/a-${i}.test.js`] = 20;
  const plan = buildShardPlan(Object.keys(timings), 2, timings, 'seed');
  const long = plan.find(entry => entry.files.includes('tests/z-long.test.js'));
  assert.equal(long.shard, 2);
  assert.ok(long.concurrentFiles.length <= 4, `${long.concurrentFiles.length} files share the long file's shard`);
  assert.ok(long.concurrentFiles.length < plan[0].concurrentFiles.length, 'fewer files share the long file shard');
});

test('verifyCoverage fails closed when a file is dropped, duplicated, or a shard was not executed', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'];
  const plan = buildShardPlan(files, 2, {}, 'seed-xyz');
  const executed = plan.map(entry => ({ ...entry, executed: true }));

  assert.equal(verifyCoverage(files, executed, 2).ok, true);

  // Drop one file
  const dropped = [
    { ...executed[0], files: executed[0].files.slice(1) },
    executed[1],
  ];
  assert.equal(verifyCoverage(files, dropped, 2).ok, false);

  // Unexecuted shard
  const unexecuted = [
    { ...executed[0], executed: false },
    executed[1],
  ];
  assert.equal(verifyCoverage(files, unexecuted, 2).ok, false);

  // Duplicate file across shards
  const duplicated = [
    executed[0],
    { ...executed[1], files: [...executed[1].files, executed[0].files[0]] },
  ];
  assert.equal(verifyCoverage(files, duplicated, 2).ok, false);
});

test('seededShuffle is deterministic for the same seed and changes order across seeds', () => {
  const items = Array.from({ length: 20 }, (_, i) => `tests/f-${i}.test.js`);
  assert.deepEqual(seededShuffle(items, 'abc'), seededShuffle(items, 'abc'));
  assert.notDeepEqual(seededShuffle(items, 'abc'), seededShuffle(items, 'def'));
  assert.deepEqual(seededShuffle(items, 'abc').slice().sort(), items.slice().sort());
});
