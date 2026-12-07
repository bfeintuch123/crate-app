'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'olivia-baseline-discovery';
process.env.CRATE_TEST_SLICE = '4/8';
require('./olivia-baseline-discovery.test.js');
