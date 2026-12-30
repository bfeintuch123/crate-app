#!/usr/bin/env node
'use strict';

// Diff-based test selector for Crate PR feedback (to be enabled on PRs once a
// GitHub Organization merge queue guarantees the full suite runs before merge).
// Fails closed to full suite on any global trigger or unmapped source file.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FULL_RERUN_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'main.js',
  'preload.js',
  'provenance.js',
  'tests/bounded-assert.js',
  'tests/test-slice-helper.js',
  'tests/figma-sfi-harness.js',
  'tests/asset-controls-cdp-helper.js',
  'tests/provenance-dual-write.test.js',
]);

const FULL_RERUN_PREFIXES = [
  '.github/workflows/',
  'scripts/run-tests',
  'scripts/ci-',
  'scripts/verify-',
  'vendor/',
];

const DOCS_ONLY_PATTERNS = [
  /^docs\//,
  /^\.codex\//,
  /^\.agents\//,
  /^\.claude\//,
  /^README\.md$/,
  /^WORKSPACE\.md$/,
  /^GLOSSARY\.md$/,
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
];

const CODE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.json', '.html', '.css', '.py', '.swift', '.sh', '.plist', '.yml', '.yaml']);

function listTrackedFiles(repoRoot = process.cwd()) {
  const git = spawnSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' });
  if (git.error || git.status !== 0) {
    throw new Error('Cannot enumerate tracked files via git ls-files.');
  }
  return git.stdout.split('\0').filter(Boolean).sort();
}

function isFullRerunTrigger(filePath) {
  if (FULL_RERUN_EXACT.has(filePath)) return true;
  return FULL_RERUN_PREFIXES.some(prefix => filePath.startsWith(prefix));
}

function isDocsOnly(filePath) {
  return DOCS_ONLY_PATTERNS.some(pattern => pattern.test(filePath));
}

function resolveRelative(repoRoot, sourceFile, spec, fileSet) {
  const baseDir = path.dirname(path.join(repoRoot, sourceFile));
  const resolved = path.resolve(baseDir, spec);
  const rel = path.relative(repoRoot, resolved).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  for (const suffix of ['', '.js', '.cjs', '.json', '/index.js']) {
    if (fileSet.has(rel + suffix)) return rel + suffix;
  }
  return null;
}

function buildReverseDependencyGraph(repoRoot, trackedFiles) {
  const fileSet = new Set(trackedFiles);
  const rdeps = new Map();
  const docsByName = new Map();
  for (const file of trackedFiles.filter(isDocsOnly)) {
    const name = path.basename(file);
    docsByName.set(name, [...(docsByName.get(name) || []), file]);
  }
  const addEdge = (target, dependent) => {
    if (target === dependent) return;
    if (!rdeps.has(target)) rdeps.set(target, new Set());
    rdeps.get(target).add(dependent);
  };

  for (const file of trackedFiles) {
    const ext = path.extname(file);
    if (!['.js', '.cjs', '.mjs'].includes(ext)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    } catch (_) {
      continue;
    }
    const reqRe = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(text)) !== null) {
      const target = resolveRelative(repoRoot, file, m[1], fileSet);
      if (target) addEdge(target, file);
    }
    const litRe = /['"]([A-Za-z0-9_./-]+\.(?:js|cjs|json|html|css|sh|py|swift|md))['"]/g;
    while ((m = litRe.exec(text)) !== null) {
      const spec = m[1];
      // Only lists of names to leave out mention it; no test reads one.
      if (spec === 'README.md') continue;
      const target = resolveRelative(repoRoot, file, spec, fileSet) || (fileSet.has(spec) ? spec : null);
      if (target) addEdge(target, file);
      // Tests reach documents with path.join(ROOT, '.codex', 'playbooks', 'x.md').
      else if (!spec.includes('/')) for (const doc of docsByName.get(spec) || []) addEdge(doc, file);
    }
  }
  return rdeps;
}

function selectTests({ repoRoot = process.cwd(), changedFiles = [], trackedFiles = null }) {
  const allTracked = trackedFiles || listTrackedFiles(repoRoot);
  const allTests = allTracked.filter(file => /^tests\/[^/]+\.test\.c?js$/.test(file)).sort();
  const normalized = [...new Set(changedFiles.filter(Boolean))].sort();

  if (normalized.length === 0) {
    return { mode: 'selected', reason: 'no-changed-files', changedFiles: [], selectedFiles: [], totalFiles: allTests.length };
  }

  const triggers = normalized.filter(isFullRerunTrigger);
  if (triggers.length > 0) {
    return {
      mode: 'full',
      reason: `full-rerun-trigger:${triggers.join(',')}`,
      changedFiles: normalized,
      fullRerunTriggers: triggers,
      selectedFiles: allTests,
      totalFiles: allTests.length,
    };
  }

  const rdeps = buildReverseDependencyGraph(repoRoot, allTracked);
  const testSet = new Set(allTests);
  const selected = new Set();

  for (const changed of normalized) {
    if (testSet.has(changed)) {
      selected.add(changed);
    }
    const visited = new Set([changed]);
    const queue = [changed];
    let hitAnyTest = testSet.has(changed);
    while (queue.length > 0) {
      const current = queue.pop();
      const parents = rdeps.get(current);
      if (!parents) continue;
      for (const parent of parents) {
        if (!visited.has(parent)) {
          visited.add(parent);
          queue.push(parent);
          if (testSet.has(parent)) {
            selected.add(parent);
            hitAnyTest = true;
          }
        }
      }
    }
    // Some tests read playbooks and AGENTS.md, so a document selects the tests
    // that name it. One that no test names selects nothing.
    if (isDocsOnly(changed)) continue;
    // Domain-level fallback mappings for non-require assets.
    if (!hitAnyTest && changed.startsWith('renderer/')) {
      for (const t of allTests) {
        if (t.includes('renderer') || t.includes('ui-stability') || t.includes('asset-controls')) {
          selected.add(t);
          hitAnyTest = true;
        }
      }
    } else if (!hitAnyTest && changed.startsWith('crate-site/')) {
      for (const t of allTests) {
        if (t.includes('crate-site') || t.includes('release-artifact-policy')) {
          selected.add(t);
          hitAnyTest = true;
        }
      }
    } else if (!hitAnyTest && changed.startsWith('native/')) {
      for (const t of allTests) {
        if (t.includes('native') || t.includes('release-artifact-policy')) {
          selected.add(t);
          hitAnyTest = true;
        }
      }
    }
    // Fail closed: any unmapped code file forces the full suite.
    if (!hitAnyTest && CODE_EXTENSIONS.has(path.extname(changed))) {
      return {
        mode: 'full',
        reason: `unmapped-code-file:${changed}`,
        changedFiles: normalized,
        fullRerunTriggers: [changed],
        selectedFiles: allTests,
        totalFiles: allTests.length,
      };
    }
  }

  return {
    mode: 'selected',
    reason: normalized.every(isDocsOnly) ? 'docs-only' : 'reachable-from-diff',
    changedFiles: normalized,
    selectedFiles: [...selected].sort(),
    totalFiles: allTests.length,
  };
}

function diffChangedFiles(repoRoot, baseRef, headRef = 'HEAD') {
  const git = spawnSync('git', ['diff', '--name-only', `${baseRef}...${headRef}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (git.error || git.status !== 0) {
    throw new Error(`git diff failed for ${baseRef}...${headRef}`);
  }
  return git.stdout.split('\n').map(s => s.trim()).filter(Boolean);
}

function main(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const val = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    args[key] = val;
  }
  const repoRoot = args.root ? path.resolve(args.root) : process.cwd();
  const changedFiles = args.changed
    ? args.changed.split(',').map(s => s.trim()).filter(Boolean)
    : diffChangedFiles(repoRoot, args.base || 'origin/v2.4.x', args.head || 'HEAD');
  const result = selectTests({ repoRoot, changedFiles });
  if (args.json === 'true') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `ci-select-tests: mode=${result.mode} reason=${result.reason} ` +
      `selected=${result.selectedFiles.length}/${result.totalFiles}`
    );
    for (const file of result.selectedFiles) console.log(file);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`ci-select-tests: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  FULL_RERUN_EXACT,
  FULL_RERUN_PREFIXES,
  buildReverseDependencyGraph,
  isFullRerunTrigger,
  selectTests,
};
