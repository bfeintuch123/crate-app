'use strict';

// Deterministic round-robin test slicer for large node:test suites.
// Keeps shared harness anchors untouched while splitting >20s suites into
// parallelizable *.part-N.test.js files without dropping or reordering hooks.
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const REAL_NODE_TEST = require('node:test');

function resolveSlice(suiteName, totalSlices) {
  const rawSlice = process.env.CRATE_TEST_SLICE;
  const targetSuite = process.env.CRATE_TEST_SLICE_SUITE;
  if (rawSlice === 'all' && (!targetSuite || targetSuite === suiteName)) {
    return { index: 0, total: 1 };
  }
  if (rawSlice && targetSuite === suiteName) {
    const match = /^(\d+)\/(\d+)$/.exec(rawSlice);
    if (!match) {
      throw new Error(`Invalid CRATE_TEST_SLICE=${rawSlice} for ${suiteName}`);
    }
    const index = Number(match[1]) - 1;
    const total = Number(match[2]);
    if (!Number.isInteger(index) || !Number.isInteger(total) || total !== totalSlices || index < 0 || index >= total) {
      throw new Error(`Out-of-range CRATE_TEST_SLICE=${rawSlice} for ${suiteName} (expected 1..${totalSlices}/${totalSlices})`);
    }
    return { index, total };
  }
  return { index: 0, total: totalSlices };
}

function sliceTest(baseTest, suiteName, totalSlices) {
  const { index, total } = resolveSlice(suiteName, totalSlices);
  if (total <= 1) return baseTest;
  let seen = 0;
  return new Proxy(baseTest, {
    apply(target, thisArg, args) {
      const current = seen;
      seen += 1;
      if (current % total !== index) return undefined;
      return Reflect.apply(target, thisArg, args);
    },
  });
}

// Re-compiles a harness-bearing test file with `test` wrapped by `sliceTest`
// only when invoked directly (never when a consumer file replaced `test` with
// its own Proxy).
function maybeRecompileSliced(callerModule, currentTest, suiteName, totalSlices) {
  if (currentTest !== REAL_NODE_TEST) return false;
  const { total } = resolveSlice(suiteName, totalSlices);
  if (total <= 1) return false;
  const filename = callerModule.filename;
  const anchor = "const test = require('node:test');";
  const source = fs.readFileSync(filename, 'utf8');
  if (source.split(anchor).length - 1 !== 1) {
    throw new Error(`Slice anchor drift in ${filename}`);
  }
  const replacement = `const test = require('./test-slice-helper').sliceTest(require('node:test'), ${JSON.stringify(suiteName)}, ${totalSlices});`;
  const compiled = new Module(filename, callerModule);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled._compile(source.replace(anchor, replacement), filename);
  return true;
}

module.exports = {
  maybeRecompileSliced,
  resolveSlice,
  sliceTest,
};
