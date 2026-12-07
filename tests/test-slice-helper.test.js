'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const { resolveSlice, sliceTest } = require('./test-slice-helper');

test('sliceTest partitions registrations into exact disjoint slices covering every test', () => {
  const savedSlice = process.env.CRATE_TEST_SLICE;
  const savedSuite = process.env.CRATE_TEST_SLICE_SUITE;
  try {
    const seenBySlice = [];
    for (let part = 1; part <= 4; part += 1) {
      process.env.CRATE_TEST_SLICE_SUITE = 'demo-suite';
      process.env.CRATE_TEST_SLICE = `${part}/4`;
      const recorded = [];
      const base = Object.assign((name) => { recorded.push(name); }, { marker: 'hooks-intact' });
      const wrapped = sliceTest(base, 'demo-suite', 4);
      assert.equal(wrapped.marker, 'hooks-intact');
      for (let i = 0; i < 15; i += 1) wrapped(`case-${i}`);
      seenBySlice.push(recorded);
    }
    const flat = seenBySlice.flat().sort();
    const expected = Array.from({ length: 15 }, (_, i) => `case-${i}`).sort();
    assert.deepEqual(flat, expected);
    assert.equal(new Set(flat).size, 15);
  } finally {
    if (savedSlice === undefined) delete process.env.CRATE_TEST_SLICE;
    else process.env.CRATE_TEST_SLICE = savedSlice;
    if (savedSuite === undefined) delete process.env.CRATE_TEST_SLICE_SUITE;
    else process.env.CRATE_TEST_SLICE_SUITE = savedSuite;
  }
});

test('resolveSlice honors CRATE_TEST_SLICE=all and rejects malformed slices', () => {
  const savedSlice = process.env.CRATE_TEST_SLICE;
  const savedSuite = process.env.CRATE_TEST_SLICE_SUITE;
  try {
    process.env.CRATE_TEST_SLICE = 'all';
    delete process.env.CRATE_TEST_SLICE_SUITE;
    assert.deepEqual(resolveSlice('any-suite', 6), { index: 0, total: 1 });

    process.env.CRATE_TEST_SLICE_SUITE = 'demo-suite';
    process.env.CRATE_TEST_SLICE = '7/6';
    assert.throws(() => resolveSlice('demo-suite', 6), /Out-of-range/);

    process.env.CRATE_TEST_SLICE = 'bad';
    assert.throws(() => resolveSlice('demo-suite', 6), /Invalid CRATE_TEST_SLICE/);
  } finally {
    if (savedSlice === undefined) delete process.env.CRATE_TEST_SLICE;
    else process.env.CRATE_TEST_SLICE = savedSlice;
    if (savedSuite === undefined) delete process.env.CRATE_TEST_SLICE_SUITE;
    else process.env.CRATE_TEST_SLICE_SUITE = savedSuite;
  }
});
