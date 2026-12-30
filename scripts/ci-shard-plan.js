#!/usr/bin/env node
'use strict';

// Timing-balanced test shard planner, solo timing-gate isolator, and
// complete-coverage verifier for Crate CI.
// Zero external dependencies.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_TIMINGS_PATH = path.resolve(__dirname, 'ci-test-timings.json');
const DEFAULT_UNKNOWN_SECONDS = 15.0;
// The workflow runs a shard's concurrent files with --test-concurrency=3.
const TEST_CONCURRENCY = 3;
// Loading one test file, which the per-test durations in the timings leave out.
const FILE_STARTUP_SECONDS = 1.0;
const SHARD1_WALL_OVERHEAD_SECONDS = 15.0;

const CHROME_PINNED_FILES = new Set([
  'tests/asset-controls-real-browser.test.js',
  'tests/asset-controls-real-browser.part-2.test.js',
  'tests/nested-asset-geometry.test.js',
  'tests/ui-stability-responsive-geometry.test.js',
]);

// Timing-sensitive 10k-asset SFI suites (100ms per-chunk row-work gate) and
// OS process-table memory-guard suites (50ms sampler timing) run solo on their
// assigned shard to avoid cross-process contention.
const SOLO_TIMING_FILES = [
  'tests/figma-staged-first-import-sqlite.test.js',
  'tests/figma-staged-first-import.test.js',
  'tests/run-tests-memory-guard.test.js',
  'tests/run-tests-memory-guard.part-2.test.js',
  'tests/run-tests-memory-guard.part-3.test.js',
  'tests/run-tests-memory-guard.part-4.test.js',
];

function sha256Lines(lines) {
  return crypto.createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

function enumerateTrackedTests(repoRoot = process.cwd()) {
  const testsDir = path.join(repoRoot, 'tests');
  const local = fs.readdirSync(testsDir)
    .filter(name => !name.startsWith('.') && /\.test\.c?js$/.test(name))
    .sort();
  if (!local.length) throw new Error('No test files found under tests/.');
  for (const name of local) {
    if (!/^[A-Za-z0-9._-]+\.test\.c?js$/.test(name)) {
      throw new Error(`Unsafe test filename: ${name}`);
    }
    const stat = fs.lstatSync(path.join(testsDir, name));
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Non-regular test entry: tests/${name}`);
    }
  }
  const files = local.map(name => `tests/${name}`);
  const git = spawnSync('git', ['ls-files', '-z', '--', 'tests/*.test.js', 'tests/*.test.cjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (git.error || git.status !== 0) {
    throw new Error('Cannot enumerate tracked tests via git ls-files.');
  }
  const tracked = git.stdout
    .split('\0')
    .filter(Boolean)
    .filter(name => /^tests\/[^/]+\.test\.c?js$/.test(name))
    .sort();
  if (JSON.stringify(files) !== JSON.stringify(tracked)) {
    throw new Error('Working tree tests/*.test.{js,cjs} differs from tracked git inventory.');
  }
  return files;
}

function loadTimings(timingsPath = DEFAULT_TIMINGS_PATH) {
  if (!timingsPath || !fs.existsSync(timingsPath)) return {};
  const parsed = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid timings file: ${timingsPath}`);
  }
  return parsed;
}

function mulberry32(seedInt) {
  let a = seedInt >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(items, seedString) {
  const result = items.slice();
  const digest = crypto.createHash('sha256').update(String(seedString)).digest();
  const rand = mulberry32(digest.readUInt32BE(0));
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

// How long the concurrent files of a shard take. `node --test` sorts the files
// it is given by name, whatever their order on the command line, and starts the
// next one when a worker is free, so a long file late in the alphabet runs alone.
function simulateConcurrentWall(files, durationOf) {
  const workers = new Array(TEST_CONCURRENCY).fill(0);
  for (const file of files.slice().sort()) {
    workers[workers.indexOf(Math.min(...workers))] += durationOf(file) + FILE_STARTUP_SECONDS;
  }
  return Math.max(...workers);
}

function buildShardPlan(files, totalShards, timings = {}, seed = 'default') {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid totalShards: ${totalShards}`);
  }
  const shards = Array.from({ length: totalShards }, (_, index) => ({
    shard: index + 1,
    soloFiles: [],
    concurrentFiles: [],
    estimatedWallSeconds: index === 0 ? SHARD1_WALL_OVERHEAD_SECONDS : 0,
    estimatedCpuSeconds: 0,
  }));

  const durationOf = file => {
    const raw = timings[file];
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_UNKNOWN_SECONDS;
  };

  const assigned = new Set();

  // 1. Pin browser-requiring tests to shard 1 soloFiles so shards 2..N do not
  // need Chrome and at most one headless Chromium runs at a time on 3-core M1.
  for (const file of files.filter(f => CHROME_PINNED_FILES.has(f)).sort()) {
    const dur = durationOf(file);
    shards[0].soloFiles.push(file);
    shards[0].estimatedCpuSeconds += dur;
    shards[0].estimatedWallSeconds += dur;
    assigned.add(file);
  }

  // 2. Pin solo timing-gate suites to the least-loaded non-Chrome shard so
  // each runs without concurrent CPU/APFS/process-table contention.
  const presentSolo = SOLO_TIMING_FILES.filter(f => files.includes(f) && !assigned.has(f));
  for (const file of presentSolo) {
    const candidates = totalShards > 1 ? shards.slice(1) : shards;
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i += 1) {
      if (candidates[i].estimatedWallSeconds < best.estimatedWallSeconds) best = candidates[i];
    }
    const dur = durationOf(file);
    best.soloFiles.push(file);
    best.estimatedCpuSeconds += dur;
    best.estimatedWallSeconds += dur;
    assigned.add(file);
  }

  // 3. Longest first, each remaining file goes to the shard that would finish
  // earliest with it. Ties go to the shard with less work.
  const unpinned = files
    .filter(file => !assigned.has(file))
    .sort((a, b) => (durationOf(b) - durationOf(a)) || a.localeCompare(b));

  const soloWall = shards.map(entry => entry.estimatedWallSeconds);
  for (const file of unpinned) {
    let best = null;
    let bestWall = Infinity;
    for (const entry of shards) {
      const wall = soloWall[entry.shard - 1] + simulateConcurrentWall([...entry.concurrentFiles, file], durationOf);
      if (wall < bestWall || (wall === bestWall && entry.estimatedCpuSeconds < best.estimatedCpuSeconds)) {
        best = entry;
        bestWall = wall;
      }
    }
    best.concurrentFiles.push(file);
    best.estimatedCpuSeconds += durationOf(file);
    best.estimatedWallSeconds = bestWall;
  }

  const inventorySha256 = sha256Lines(files.slice().sort());
  const combined = [];
  for (const entry of shards) {
    entry.concurrentFiles = seededShuffle(entry.concurrentFiles, `${seed}:shard-${entry.shard}`);
    entry.files = [...entry.soloFiles, ...entry.concurrentFiles];
    combined.push(...entry.files);
    entry.estimatedWallSeconds = Math.round(entry.estimatedWallSeconds * 10) / 10;
    entry.estimatedCpuSeconds = Math.round(entry.estimatedCpuSeconds * 10) / 10;
    entry.inventoryCount = files.length;
    entry.inventorySha256 = inventorySha256;
    entry.shardCount = entry.files.length;
    entry.shardSha256 = sha256Lines(entry.files.slice().sort());
    entry.totalShards = totalShards;
    entry.seed = String(seed);
  }
  combined.sort();
  if (combined.length !== files.length || JSON.stringify(combined) !== JSON.stringify(files.slice().sort())) {
    throw new Error('Internal shard partition mismatch.');
  }
  return shards;
}

function verifyCoverage(expectedFiles, manifests, totalShards) {
  const sortedExpected = expectedFiles.slice().sort();
  const expectedSha = sha256Lines(sortedExpected);
  if (!Array.isArray(manifests) || manifests.length !== totalShards) {
    return { ok: false, error: `Expected ${totalShards} shard manifests, found ${manifests ? manifests.length : 0}.` };
  }
  const seenShards = new Set();
  const seenFiles = new Set();
  const duplicates = [];
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object') {
      return { ok: false, error: 'Malformed shard manifest object.' };
    }
    if (manifest.executed !== true) {
      return { ok: false, error: `Shard ${manifest.shard} manifest was not marked executed.` };
    }
    if (manifest.totalShards !== totalShards) {
      return { ok: false, error: `Shard ${manifest.shard} reported totalShards=${manifest.totalShards}, expected ${totalShards}.` };
    }
    if (manifest.inventorySha256 !== expectedSha) {
      return { ok: false, error: `Shard ${manifest.shard} inventorySha256 mismatch.` };
    }
    if (seenShards.has(manifest.shard)) {
      return { ok: false, error: `Duplicate manifest for shard ${manifest.shard}.` };
    }
    seenShards.add(manifest.shard);
    if (!Array.isArray(manifest.files)) {
      return { ok: false, error: `Shard ${manifest.shard} missing files array.` };
    }
    for (const file of manifest.files) {
      if (seenFiles.has(file)) duplicates.push(file);
      seenFiles.add(file);
    }
  }
  for (let s = 1; s <= totalShards; s += 1) {
    if (!seenShards.has(s)) {
      return { ok: false, error: `Missing manifest for shard ${s}.` };
    }
  }
  if (duplicates.length > 0) {
    return { ok: false, error: `Duplicate files across shards: ${duplicates.join(', ')}` };
  }
  const missing = sortedExpected.filter(file => !seenFiles.has(file));
  const extra = [...seenFiles].filter(file => !sortedExpected.includes(file));
  if (missing.length > 0 || extra.length > 0) {
    return {
      ok: false,
      error: `Shard union mismatch: missing=${missing.length} (${missing.slice(0, 5).join(', ')}), extra=${extra.length} (${extra.slice(0, 5).join(', ')}).`,
    };
  }
  return {
    ok: true,
    totalFiles: sortedExpected.length,
    inventorySha256: expectedSha,
    totalShards,
  };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      flags[arg.slice(2)] = 'true';
    }
  }
  return flags;
}

function collectManifestFiles(dirPath) {
  const results = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /^shard-\d+\.json$/.test(entry.name)) results.push(full);
    }
  }
  walk(dirPath);
  return results.sort();
}

function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (command === 'plan') {
    const shard = Number(flags.shard);
    const total = Number(flags.total);
    const seed = flags.seed || process.env.GITHUB_SHA || 'local';
    const timingsPath = flags.timings || DEFAULT_TIMINGS_PATH;
    const outPath = flags.out;
    const soloOutPath = flags['solo-out'];
    const manifestPath = flags.manifest;
    if (!Number.isInteger(shard) || !Number.isInteger(total) || shard < 1 || shard > total || !outPath || !manifestPath) {
      throw new Error('Usage: node scripts/ci-shard-plan.js plan --shard N --total M --out <list> [--solo-out <list>] --manifest <json> [--seed S]');
    }
    const files = enumerateTrackedTests();
    const timings = loadTimings(timingsPath);
    const plan = buildShardPlan(files, total, timings, seed);
    const selected = plan[shard - 1];
    fs.writeFileSync(outPath, selected.concurrentFiles.length ? selected.concurrentFiles.join('\n') + '\n' : '', { mode: 0o600 });
    if (soloOutPath) {
      fs.writeFileSync(soloOutPath, selected.soloFiles.length ? selected.soloFiles.join('\n') + '\n' : '', { mode: 0o600 });
    }
    fs.writeFileSync(manifestPath, JSON.stringify({ ...selected, executed: false }, null, 2) + '\n', { mode: 0o600 });
    console.log(
      `ci-shard-plan: shard=${shard}/${total} solo=${selected.soloFiles.length} concurrent=${selected.concurrentFiles.length} ` +
      `total=${selected.shardCount}/${selected.inventoryCount} estWall=${selected.estimatedWallSeconds}s ` +
      `estCpu=${selected.estimatedCpuSeconds}s seed=${selected.seed} inventory=${selected.inventorySha256.slice(0, 12)}`
    );
    return;
  }
  if (command === 'mark-executed') {
    const manifestPath = flags.manifest;
    const durationSeconds = Number(flags['duration-seconds']);
    const budgetSeconds = flags['budget-seconds'] !== undefined ? Number(flags['budget-seconds']) : null;
    if (!manifestPath || !Number.isFinite(durationSeconds)) {
      throw new Error('Usage: node scripts/ci-shard-plan.js mark-executed --manifest <json> --duration-seconds <num> [--budget-seconds <num>]');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.executed = true;
    manifest.actualDurationSeconds = Math.round(durationSeconds * 10) / 10;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    console.log(
      `ci-shard-plan: shard ${manifest.shard}/${manifest.totalShards} completed ` +
      `${manifest.shardCount} files in ${manifest.actualDurationSeconds}s`
    );
    if (budgetSeconds !== null && Number.isFinite(budgetSeconds) && durationSeconds > budgetSeconds) {
      throw new Error(
        `CI budget exceeded: shard ${manifest.shard}/${manifest.totalShards} took ${manifest.actualDurationSeconds}s (budget ${budgetSeconds}s).`
      );
    }
    return;
  }
  if (command === 'verify-coverage') {
    const total = Number(flags.total);
    const manifestsDir = flags['manifests-dir'];
    if (!Number.isInteger(total) || total < 1 || !manifestsDir) {
      throw new Error('Usage: node scripts/ci-shard-plan.js verify-coverage --total M --manifests-dir <dir>');
    }
    const expectedFiles = enumerateTrackedTests();
    const manifestPaths = collectManifestFiles(manifestsDir);
    const manifests = manifestPaths.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
    const verification = verifyCoverage(expectedFiles, manifests, total);
    if (!verification.ok) {
      throw new Error(`Shard coverage verification failed: ${verification.error}`);
    }
    const summary = manifests
      .slice()
      .sort((a, b) => a.shard - b.shard)
      .map(m => `shard-${m.shard}:${m.shardCount}f/${m.actualDurationSeconds ?? '?'}s`)
      .join(' ');
    console.log(
      `ci-shard-plan: verified complete coverage (${verification.totalFiles} files across ${total} shards, ` +
      `inventory=${verification.inventorySha256.slice(0, 12)}) [${summary}]`
    );
    if (flags['summary-out']) {
      fs.writeFileSync(flags['summary-out'], JSON.stringify({
        inventorySha256: verification.inventorySha256,
        totalFiles: verification.totalFiles,
        totalShards: total,
        shards: manifests.sort((a, b) => a.shard - b.shard),
      }, null, 2) + '\n', { mode: 0o600 });
    }
    return;
  }
  throw new Error(`Unknown command: ${command || '(none)'}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`ci-shard-plan: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  CHROME_PINNED_FILES,
  SOLO_TIMING_FILES,
  buildShardPlan,
  enumerateTrackedTests,
  loadTimings,
  seededShuffle,
  sha256Lines,
  verifyCoverage,
};
