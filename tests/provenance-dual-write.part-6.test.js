'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'provenance-dual-write';
process.env.CRATE_TEST_SLICE = '6/6';
require('./provenance-dual-write.test.js');
