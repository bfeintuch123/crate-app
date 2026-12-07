'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'olivia-baseline-discovery';
process.env.CRATE_TEST_SLICE = '3/4';
require('./olivia-baseline-discovery.test.js');
