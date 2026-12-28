'use strict';

const { mock } = require('node:test');
const assert = require('./bounded-assert');

// Dispatch both copies before awaiting either. Pin only the wall clock during
// dispatch so asynchronous deadlines and the app's own timers keep working.
function twice(dispatch, now = Date.now()) {
  mock.timers.enable({ apis: ['Date'], now });
  try {
    const invoke = async () => {
      assert.equal(Date.now(), now);
      return dispatch();
    };
    return Promise.all([invoke(), invoke()]);
  } finally {
    mock.timers.reset();
  }
}

module.exports = { twice };
