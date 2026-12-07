#!/usr/bin/env node
'use strict';

// Parallel syntax check across every tracked JavaScript file (*.js, *.cjs)
// plus crate-site asset versioning verification. Lists every failure instead
// of stopping on the first.
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

function listTrackedJsFiles() {
  const git = spawnSync('git', ['ls-files', '-z', '--', '*.js', '*.cjs'], { encoding: 'utf8' });
  if (git.error || git.status !== 0) {
    throw new Error('Cannot enumerate tracked JS files via git ls-files.');
  }
  return git.stdout.split('\0').filter(Boolean).sort();
}

function checkFileSyntax(file) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => resolve({ file, ok: false, error: err.message }));
    child.on('close', code => resolve({ file, ok: code === 0, error: stderr.trim() }));
  });
}

async function run() {
  const startedAt = Date.now();
  const files = listTrackedJsFiles();
  const concurrency = Math.max(2, Math.min(8, os.cpus().length || 4));
  let cursor = 0;
  const failures = [];

  async function worker() {
    while (cursor < files.length) {
      const file = files[cursor];
      cursor += 1;
      const res = await checkFileSyntax(file);
      if (!res.ok) failures.push(`${res.file}: ${res.error || 'syntax error'}`);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const siteCheck = spawnSync(process.execPath, ['scripts/version-crate-site-assets.js', '--check'], {
    encoding: 'utf8',
  });
  if (siteCheck.error || siteCheck.status !== 0) {
    failures.push(`scripts/version-crate-site-assets.js --check: ${(siteCheck.stderr || siteCheck.stdout || '').trim()}`);
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
  if (failures.length > 0) {
    console.error(`ci-syntax-check: ${failures.length} failure(s) across ${files.length} files (${elapsed}s):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`ci-syntax-check: verified ${files.length} tracked JS/CJS files + site assets in ${elapsed}s.`);
}

if (require.main === module) run();
