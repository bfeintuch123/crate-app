'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'provenance-dual-write';
process.env.CRATE_TEST_SLICE = '2/8';
require('./provenance-dual-write.test.js');
