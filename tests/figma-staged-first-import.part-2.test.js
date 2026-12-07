'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'figma-staged-first-import';
process.env.CRATE_TEST_SLICE = '2/4';
require('./figma-staged-first-import.test.js');
