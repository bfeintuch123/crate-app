'use strict';
// DIAG PROBE ONLY (fix12, never merge).  The one-click import -> decision ->
// Package Review -> package pathway for 10k synthetic Figma assets, on
// unchanged product code, in isolated children (tests/pkg-10k-child.js; a
// fresh synthetic profile and TMPDIR each run): the JSON fallback store and
// SQLite, interleaved.  Prints one PKG_RUN line per run and PKG_SUMMARY per
// store (JSON after the tag).  Fails if a run wrote no result or did not
// package all 10k assets with the expected bytes; every failure carries its
// label (HARNESS, PRODUCT or UNKNOWN) and the evidence for it.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHILD = path.join(__dirname, 'pkg-10k-child.js');
const COUNT = Number(process.env.PKG_COUNT || 10000);
const ORDER = (process.env.PKG_ORDER || 'fallback,sqlite,fallback,sqlite,fallback,sqlite,fallback,fallback,fallback').split(',').map(item => item.trim()).filter(Boolean);
const BUDGET_MS = Number(process.env.PKG_BUDGET_MS || 44 * 60 * 1000);
const CHILD_CAP_MS = Number(process.env.PKG_CHILD_CAP_MS || 9 * 60 * 1000);
const started = Date.now();
const runs = [];

function summarizeWrites(writes) {
  const byWindow = {};
  for (const entry of writes || []) {
    const bucket = byWindow[entry.window] || (byWindow[entry.window] = { count: 0, keys: {}, callers: {} });
    bucket.count += 1;
    bucket.keys[entry.key] = (bucket.keys[entry.key] || 0) + 1;
    const caller = (entry.frames || []).slice(0, 3).join(' < ') || 'unknown';
    bucket.callers[caller] = (bucket.callers[caller] || 0) + 1;
  }
  for (const bucket of Object.values(byWindow)) {
    bucket.callers = Object.entries(bucket.callers).sort((a, b) => b[1] - a[1]).slice(0, 5);
  }
  return byWindow;
}

test('PKG fix12: one-click 10k import to package, fallback and SQLite (probe only)', { timeout: 56 * 60 * 1000 }, () => {
  ORDER.forEach((backend, index) => {
    const seq = index + 1;
    if (Date.now() - started > BUDGET_MS) {
      console.log(`PKG_RUN ${JSON.stringify({ seq, backend, status: 'NOT-RUN', reason: 'budget' })}`);
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg10k-run-'));
    const out = path.join(tmp, 'result.json');
    const startedAt = Date.now();
    const child = spawnSync(process.execPath, [CHILD], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: CHILD_CAP_MS,
      env: { ...process.env, NODE_TEST_CONTEXT: '', TMPDIR: tmp, CRATE_SFI_BACKEND: backend, PKG_COUNT: String(COUNT), PKG_OUT: out },
    });
    const childMs = Date.now() - startedAt;
    let record = null;
    try { record = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { record = null; }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    if (!record) {
      const entry = {
        seq, backend, status: child.signal ? 'killed-at-cap' : 'no-result', label: child.signal ? 'UNKNOWN' : 'HARNESS', childMs, exit: child.status,
        stderr: String(child.stderr || '').slice(-2000).split(os.homedir()).join('<realhome>').split(os.tmpdir()).join('<tmp>'),
      };
      runs.push(entry);
      console.log(`PKG_RUN ${JSON.stringify(entry)}`);
      return;
    }
    const { writes, ...rest } = record;
    const entry = { seq, childMs, exit: child.status, ...rest, writesByStep: summarizeWrites(writes) };
    runs.push(entry);
    console.log(`PKG_RUN ${JSON.stringify(entry)}`);
  });
  for (const backend of [...new Set(ORDER)]) {
    const mine = runs.filter(entry => entry.backend === backend);
    const failures = mine.filter(entry => entry.status !== 'OK' && entry.status !== 'OK-AFTER-REFRESH');
    const byLabel = {};
    for (const entry of failures) {
      const key = `${entry.label || 'UNKNOWN'}@${entry.failedStep || entry.status}`;
      byLabel[key] = (byLabel[key] || 0) + 1;
    }
    console.log(`PKG_SUMMARY ${JSON.stringify({
      backend, runs: mine.length,
      ok: mine.filter(entry => entry.status === 'OK').length,
      okAfterRefresh: mine.filter(entry => entry.status === 'OK-AFTER-REFRESH').length,
      failures: byLabel,
      gateFails: mine.filter(entry => entry.gate === 'FAIL').length,
      childMsMean: mine.length ? Math.round(mine.reduce((sum, entry) => sum + entry.childMs, 0) / mine.length) : null,
    })}`);
  }
  console.log(`PKG_DONE ${JSON.stringify({ runs: runs.length, elapsedMs: Date.now() - started })}`);
  const bad = runs.filter(entry => entry.status !== 'OK' && entry.status !== 'OK-AFTER-REFRESH' && entry.status !== 'NOT-RUN');
  assert.equal(bad.length, 0, `every run packaged all ${COUNT} assets with the expected bytes: ${JSON.stringify(bad.map(entry => [entry.seq, entry.backend, entry.label, entry.failedStep || entry.status]))}`);
});
