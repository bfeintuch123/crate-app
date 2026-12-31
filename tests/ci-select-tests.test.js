'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { selectTests } = require('../scripts/ci-select-tests');

const REPO_ROOT = path.resolve(__dirname, '..');

test('selectTests narrows PR feedback for isolated parser modules', () => {
  const result = selectTests({
    repoRoot: REPO_ROOT,
    changedFiles: ['parsers/figma-network.js'],
  });
  assert.equal(result.mode, 'selected');
  assert.equal(result.selectedFiles.includes('tests/figma-network-limits.test.js'), true);
  assert.ok(result.selectedFiles.length < result.totalFiles);

  // Also includes .test.cjs suites added to CI inventory.
  const cjsResult = selectTests({
    repoRoot: REPO_ROOT,
    changedFiles: ['tests/portable-pictures.test.cjs'],
  });
  assert.equal(cjsResult.mode, 'selected');
  assert.equal(cjsResult.selectedFiles.includes('tests/portable-pictures.test.cjs'), true);
});

test('selectTests forces full suite on global triggers and unmapped code files', () => {
  for (const trigger of [
    'package-lock.json',
    '.github/workflows/security-gate.yml',
    'scripts/run-tests.js',
    'main.js',
  ]) {
    const result = selectTests({ repoRoot: REPO_ROOT, changedFiles: [trigger] });
    assert.equal(result.mode, 'full', trigger);
    assert.equal(result.selectedFiles.length, result.totalFiles, trigger);
  }

  // Unmapped synthetic code file fails closed to full suite.
  const unmapped = selectTests({
    repoRoot: REPO_ROOT,
    changedFiles: ['parsers/brand-new-unreferenced-module.js'],
  });
  assert.equal(unmapped.mode, 'full');
  assert.match(unmapped.reason, /^unmapped-code-file:/);
});

test('selectTests runs the tests that read a changed document, and none when no test names it', () => {
  const realHit = selectTests({
    repoRoot: REPO_ROOT,
    changedFiles: ['.codex/tools/cloudflare-pages/verify-toolchain.cjs'],
  });
  assert.equal(realHit.selectedFiles.includes('tests/pages-toolchain-policy.test.js'), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-select-doc-reader-'));
  try {
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs/policy.md'), '# Policy\n');
    fs.writeFileSync(
      path.join(tmp, 'tests/doc-reader.test.js'),
      "const fs = require('node:fs'); fs.readFileSync('docs/policy.md', 'utf8');\n"
    );
    const trackedFiles = ['docs/policy.md', 'tests/doc-reader.test.js'];
    const hit = selectTests({ repoRoot: tmp, changedFiles: ['docs/policy.md'], trackedFiles });
    assert.equal(hit.selectedFiles.includes('tests/doc-reader.test.js'), true);
    const miss = selectTests({ repoRoot: tmp, changedFiles: ['docs/no-test-names-this.md'], trackedFiles });
    assert.deepEqual([miss.mode, miss.reason, miss.selectedFiles], ['selected', 'docs-only', []]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const unread = selectTests({ repoRoot: REPO_ROOT, changedFiles: ['docs/no-test-names-this.md'] });
  assert.deepEqual([unread.mode, unread.reason, unread.selectedFiles], ['selected', 'docs-only', []]);
});

test('negative proof: hiding a real breaking change from selection is caught and turns full CI red', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-select-neg-proof-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    // Two independent modules and tests: a real breaking change in src/secret.js
    // is deliberately hidden from the changed-file list passed to selection.
    fs.writeFileSync(path.join(tmp, 'src/ok.js'), 'module.exports = { value: 1 };\n');
    fs.writeFileSync(path.join(tmp, 'src/secret.js'), 'module.exports = { expected: 999 };\n');
    fs.writeFileSync(
      path.join(tmp, 'tests/ok.test.js'),
      "const test = require('node:test');\n" +
      "const { value } = require('../src/ok');\n" +
      "test('ok', () => { if (value !== 1) throw new Error('expected 1'); });\n"
    );
    fs.writeFileSync(
      path.join(tmp, 'tests/secret.test.js'),
      "const test = require('node:test');\n" +
      "const { expected } = require('../src/secret');\n" +
      "test('secret', () => { if (expected !== 42) throw new Error('regression: expected 42, got ' + expected); });\n"
    );
    const trackedFiles = ['src/ok.js', 'src/secret.js', 'tests/ok.test.js', 'tests/secret.test.js'];

    // Selection only sees src/ok.js because src/secret.js was hidden on purpose.
    const narrowed = selectTests({ repoRoot: tmp, changedFiles: ['src/ok.js'], trackedFiles });
    assert.equal(narrowed.mode, 'selected');
    assert.deepEqual(narrowed.selectedFiles, ['tests/ok.test.js']);

    // Narrowed PR run passes because the breaking change was hidden from it...
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const prRun = spawnSync(process.execPath, ['--test', ...narrowed.selectedFiles], {
      cwd: tmp,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.equal(prRun.status, 0);

    // ...and the full-suite merge-queue run catches the hidden breaking change and goes RED.
    const fullRun = spawnSync(process.execPath, ['--test', 'tests/ok.test.js', 'tests/secret.test.js'], {
      cwd: tmp,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.notEqual(fullRun.status, 0, 'full suite must go red when a real breaking change is hidden from selection');
    assert.match(fullRun.stdout + fullRun.stderr, /regression: expected 42, got 999/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
