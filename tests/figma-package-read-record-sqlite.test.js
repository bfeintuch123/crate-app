// #384 fix c1 (MF-6): the Package read-record tests on the SQLite project
// store.  Same tests as figma-package-read-record.test.js; only the backend
// differs (main.js sees a real-looking electron-store and opens SQLite).
'use strict';

process.env.CRATE_SFI_BACKEND = 'sqlite';
require('./figma-package-read-record.test.js');
