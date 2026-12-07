'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'figma-staged-first-import-sqlite';
process.env.CRATE_TEST_SLICE = '4/4';
require('./figma-staged-first-import-sqlite.test.js');
