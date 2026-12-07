'use strict';
process.env.CRATE_TEST_SLICE_SUITE = 'illustrator-failed-reading-scope';
process.env.CRATE_TEST_SLICE = '2/3';
require('./illustrator-failed-reading-scope.test.js');
