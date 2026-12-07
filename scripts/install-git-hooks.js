#!/usr/bin/env node
'use strict';

// Configures local git hooks (.githooks/) for Crate so pre-commit (<1s) and
// pre-push (<9s) run automatically for both humans and agents.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const hooksDir = path.join(repoRoot, '.githooks');
for (const hook of ['pre-commit', 'pre-push']) {
  fs.chmodSync(path.join(hooksDir, hook), 0o755);
}
const res = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], {
  cwd: repoRoot,
  stdio: 'inherit',
});
if (res.error || res.status !== 0) {
  process.exitCode = 1;
} else {
  console.log('Configured git core.hooksPath=.githooks (pre-commit + pre-push active).');
}
