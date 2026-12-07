'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'figma-staged-first-import';
process.env.CRATE_TEST_SLICE = '3/4';
require('./figma-staged-first-import.test.js');
