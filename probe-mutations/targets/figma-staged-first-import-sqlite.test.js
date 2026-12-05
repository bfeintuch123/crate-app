// PR #385 (run 348): the Staged First Import tests on the SQLite project
// store.  Same tests as figma-staged-first-import.test.js; only the backend
// differs (main.js sees a real-looking electron-store and opens SQLite).
'use strict';

process.env.CRATE_SFI_BACKEND = 'sqlite';
require('./figma-staged-first-import.test.js');
