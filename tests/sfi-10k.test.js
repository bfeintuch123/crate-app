'use strict';
// PROBE ONLY. Never merge. SP-03 for PR #385 run 348 (Staged First Import),
// plus relay 1's click -> Package Review arm.  Runs on a temporary draft
// probe PR on GitHub-hosted macOS.
//
// Each arm runs tests/sfi-10k-child.js in a private `git archive` copy of a
// tree: the candidate (this checkout's HEAD, duty 1), the candidate with
// FIGMA_STAGE_DUTY_FACTOR = 0, and the base 2177a58 (matched arms only).
// Both storage paths: CRATE_SFI_BACKEND=fallback|sqlite.
//
// Prints, per run:
//   SFI_10K_OCC   every stage / stage-index / delta / release / discard
//                 occurrence with its rowsMs (the gate: <= 100 ms each)
//   SFI_10K_RUN   whole turn, fixed release cost, tail, downloads, CDN time
//   SFI_10K_CLICK click -> Review latency, genuine network vs Crate remainder
//   SFI_10K_PARITY base vs candidate: rows, identities, origin, names, page,
//                 scope, baseline, packaged SHA-256, manifest
// and fails if any candidate occurrence is over 100 ms of row work.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE_SHA = '2177a58fd3441ae629643791a6d51c55172ae3ce';
const REPEATS = Number(process.env.SFI_10K_REPEATS || 3);
const TOTAL_BUDGET_MS = Number(process.env.SFI_10K_BUDGET_MS || 45 * 60 * 1000);
const ROW_WORK_LIMIT_MS = 100;
const BASE_CAP_MS = Number(process.env.SFI_10K_BASE_CAP_MS || 240000);
const ONLY = (process.env.SFI_10K_ARMS || 'F10K-ROLLBACK,LATE-CONFLICT,STANDING-SKIP,PENDING-DECISION').split(',').map(item => item.trim()).filter(Boolean);
const started = Date.now();

// name, count, trees, backends, duties, injected latencies
const ARMS = [
  { name: 'F10K', count: 10000, trees: ['cand', 'base'], backends: ['fallback', 'sqlite'], duties: [1, 0] },
  { name: 'F10K-ROLLBACK', count: 10000, trees: ['cand'], backends: ['fallback', 'sqlite'], duties: [1] },
  { name: 'LATE-CONFLICT', count: 10000, trees: ['cand'], backends: ['fallback', 'sqlite'], duties: [1] },
  { name: 'STANDING-SKIP', count: 10000, trees: ['cand'], backends: ['fallback', 'sqlite'], duties: [1] },
  { name: 'PENDING-DECISION', count: 10000, trees: ['cand'], backends: ['fallback', 'sqlite'], duties: [1] },
  { name: 'L250', count: 250, trees: ['cand', 'base'], backends: ['fallback'], duties: [1] },
  { name: 'L1000', count: 1000, trees: ['cand', 'base'], backends: ['fallback'], duties: [1] },
  { name: 'CLICK1K', count: 1000, trees: ['cand', 'base'], backends: ['fallback'], duties: [1], apiMs: 400, cdnMs: 20 },
  { name: 'CLICK10K', count: 10000, trees: ['cand', 'base'], backends: ['fallback'], duties: [1], apiMs: 400, cdnMs: 20 },
].filter(arm => ONLY.length === 0 || ONLY.includes(arm.name));

function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, ...options });
}

const trees = new Map();
function makeTree(label, sha, { duty = 1 } = {}) {
  const key = `${label}-${duty}`;
  if (trees.has(key)) return trees.get(key);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sfi10k-${key}-`));
  const archive = run('/bin/sh', ['-c', `git -C "${ROOT}" archive ${sha} | tar -x -C "${dir}"`]);
  assert.equal(archive.status, 0, archive.stderr);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  for (const file of ['figma-sfi-harness.js', 'sfi-10k-child.js']) {
    fs.copyFileSync(path.join(ROOT, 'tests', file), path.join(dir, 'tests', file));
  }
  if (duty !== 1) {
    const mainPath = path.join(dir, 'main.js');
    const source = fs.readFileSync(mainPath, 'utf8');
    assert.ok(source.includes('const FIGMA_STAGE_DUTY_FACTOR = 1;'), 'the duty constant');
    fs.writeFileSync(mainPath, source.replace('const FIGMA_STAGE_DUTY_FACTOR = 1;', `const FIGMA_STAGE_DUTY_FACTOR = ${duty};`));
  }
  trees.set(key, dir);
  return dir;
}

const results = [];
function runArm(arm, treeLabel, backend, duty, rep) {
  const sha = treeLabel === 'base' ? BASE_SHA : 'HEAD';
  const dir = makeTree(treeLabel, sha, { duty });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfi10k-run-'));
  const out = path.join(tmp, 'result.json');
  const capMs = treeLabel === 'base' && arm.count >= 10000 ? BASE_CAP_MS : 25 * 60 * 1000;
  const startedAt = Date.now();
  const child = run(process.execPath, [path.join(dir, 'tests', 'sfi-10k-child.js')], {
    cwd: dir,
    timeout: capMs,
    env: {
      ...process.env, NODE_TEST_CONTEXT: '', TMPDIR: tmp, CRATE_SFI_BACKEND: backend,
      SFI_10K_ARM: arm.name, SFI_10K_COUNT: String(arm.count), SFI_10K_OUT: out,
      SFI_10K_API_MS: String(arm.apiMs || 0), SFI_10K_CDN_MS: String(arm.cdnMs || 0),
    },
  });
  const childMs = Date.now() - startedAt;
  let record = null;
  try { record = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { record = null; }
  const entry = { arm: arm.name, tree: treeLabel, backend, duty, rep, childMs, exit: child.status, signal: child.signal, record };
  results.push(entry);
  const tag = `rep=${rep} arm=${arm.name} tree=${treeLabel} backend=${backend} duty=${duty}`;
  if (!record) {
    console.log(`SFI_10K_RUN ${tag} status=${child.signal ? 'killed-at-cap' : 'no-result'} exit=${child.status} childMs=${childMs}`);
    if (child.stderr) console.log(`SFI_10K_STDERR ${tag} ${JSON.stringify(String(child.stderr).slice(-2000))}`);
    return entry;
  }
  const occ = record.occurrences || {};
  for (const kind of ['stage', 'stage-index', 'delta', 'release', 'discard']) {
    (occ[kind] || []).forEach((item, index) => {
      console.log(`SFI_10K_OCC ${tag} kind=${kind} n=${index + 1} rowsMs=${item.rowsMs} items=${item.items ?? ''} ` +
        `ms=${item.ms ?? ''} realpath=${item.realpath ?? ''} outcome=${item.outcome ?? ''} step=${item.step ?? ''}`);
    });
  }
  (occ.legacyWrites || []).forEach((item, index) => {
    console.log(`SFI_10K_OCC ${tag} kind=legacy-write n=${index + 1} rowsMs=${item.rowsMs} ms=${item.ms}`);
  });
  const committed = (occ.release || []).find(item => item.outcome === 'committed');
  console.log(`SFI_10K_RUN ${tag} wholeMs=${record.wholeMs ?? ''} releaseRowsMs=${committed ? committed.rowsMs : ''} ` +
    `releaseFixedMs=${committed ? committed.ms - committed.rowsMs : ''} tailMs=${record.tailMs ?? ''} downloads=${record.downloads ?? ''} ` +
    `cdnUnionMs=${record.cdnUnionMs ?? ''} rows=${record.rows ? record.rows.length : (record.rowsAfter ?? '')} childMs=${childMs}` +
    `${record.notApplicable ? ` notApplicable=${JSON.stringify(record.notApplicable)}` : ''}${record.error ? ` error=${JSON.stringify(record.error).slice(0, 500)}` : ''}`);
  if (arm.name.startsWith('CLICK')) {
    console.log(`SFI_10K_CLICK ${tag} clickToReviewMs=${record.clickToReviewMs} clickToScanMs=${record.clickToScanMs} ` +
      `genuineNetworkMs=${record.genuineNetworkMs} crateRemainderMs=${record.crateRemainderMs} apiCalls=${record.apiCalls} ` +
      `downloads=${record.downloads} preScanCalls=${record.preScanCalls} reviewOpened=${record.reviewOpened} reviewFiles=${record.reviewFiles}`);
  }
  return entry;
}

function parity(rep, arm, backend, cand, base) {
  const tag = `rep=${rep} arm=${arm.name} backend=${backend}`;
  if (!cand || !base || !cand.record || !base.record || !cand.record.rows || !base.record.rows) {
    console.log(`SFI_10K_PARITY ${tag} result=NOT-COMPARED`);
    return;
  }
  const diffs = [];
  const a = cand.record;
  const b = base.record;
  if (a.rows.length !== b.rows.length) diffs.push(`rows ${b.rows.length}->${a.rows.length}`);
  const fields = ['identity', 'origin', 'name', 'page', 'scope'];
  for (let i = 0; i < Math.min(a.rows.length, b.rows.length); i++) {
    for (const field of fields) if (a.rows[i][field] !== b.rows[i][field]) { diffs.push(`row ${i} ${field}`); break; }
    if (diffs.length > 20) break;
  }
  for (const field of ['established', 'pending', 'status']) {
    if ((a.baseline || {})[field] !== (b.baseline || {})[field]) diffs.push(`baseline.${field} ${b.baseline?.[field]}->${a.baseline?.[field]}`);
  }
  if (JSON.stringify(a.packaged || null) !== JSON.stringify(b.packaged || null)) diffs.push('packaged SHA-256 list');
  if (JSON.stringify(a.manifest || null) !== JSON.stringify(b.manifest || null)) diffs.push('manifest (normalized)');
  console.log(`SFI_10K_PARITY ${tag} result=${diffs.length ? 'DIFF' : 'SAME'} ${diffs.length ? JSON.stringify(diffs) : ''}`);
}

test('SFI_10K: staged first import row work, parity and click -> Review latency (probe only)', { timeout: 56 * 60 * 1000 }, () => {
  for (let rep = 1; rep <= REPEATS; rep++) {
    for (const arm of ARMS) {
      for (const backend of arm.backends) {
        for (const duty of arm.duties) {
          if (Date.now() - started > TOTAL_BUDGET_MS) {
            console.log(`SFI_10K_RUN rep=${rep} arm=${arm.name} backend=${backend} duty=${duty} status=NOT-RUN reason=budget`);
            continue;
          }
          // Alternate the tree order per repeat (same runner, interleaved).
          const order = arm.trees.length === 2 && duty === 1 ? (rep % 2 === 1 ? ['base', 'cand'] : ['cand', 'base']) : ['cand'];
          const ran = {};
          for (const tree of order) ran[tree] = runArm(arm, tree, backend, duty, rep);
          if (ran.base && ran.cand) parity(rep, arm, backend, ran.cand, ran.base);
        }
      }
    }
  }
  const over = [];
  for (const entry of results) {
    if (entry.tree !== 'cand' || !entry.record || !entry.record.occurrences) continue;
    for (const kind of ['stage', 'stage-index', 'delta', 'release', 'discard']) {
      for (const item of entry.record.occurrences[kind] || []) {
        if (!(item.rowsMs <= ROW_WORK_LIMIT_MS)) over.push(`${entry.rep}-${entry.arm}-${entry.backend}-d${entry.duty} ${kind} ${item.rowsMs}`);
      }
    }
  }
  console.log(`SFI_10K_GATE result=${over.length ? 'FAIL' : 'PASS'} over=${JSON.stringify(over.slice(0, 50))}`);
  for (const dir of trees.values()) fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(over, [], 'every candidate row-work occurrence is <= 100 ms');
});
