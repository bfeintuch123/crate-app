'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'run-tests-memory-guard';
process.env.CRATE_TEST_SLICE = '3/4';
require('./run-tests-memory-guard.test.js');
