'use strict';
// pruneExcludedAutoCapturedFiles reads the store's package output folders
// once per prune instead of once per row.  A differential test: the real
// exclusion functions run in a vm context with a counting store, against
// base's per-row prune (copied verbatim below), on the same inputs.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function extractTopLevelFunction(name) {
  const start = MAIN.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `main.js defines ${name}`);
  const end = MAIN.indexOf('\n}\n', start);
  return MAIN.slice(start + 1, end + 2);
}

function extractConstant(name) {
  const start = MAIN.indexOf(`\nconst ${name} = `);
  assert.ok(start >= 0, `main.js defines ${name}`);
  const end = MAIN.indexOf(';\n', start);
  return MAIN.slice(start + 1, end + 1);
}

// Base (532e116) pruneExcludedAutoCapturedFiles, verbatim: one call of
// isAutoCaptureExcludedPath per row, whose default argument reads the store.
const BASE_PRUNE = `function basePruneExcludedAutoCapturedFiles(project) {
  if (!project || !Array.isArray(project.files)) return false;

  const before = project.files.length;
  project.files = project.files.filter(file => {
    if (!file || file.source === 'manual-browse' || file.source === 'manual') return true;
    return !isAutoCaptureExcludedPath(file.path);
  });
  return project.files.length !== before;
}`;

function load(state) {
  const context = {
    path,
    Set,
    Array,
    store: {
      get(key, fallback) {
        if (key === 'quickPackageOutputPaths') return JSON.parse(JSON.stringify(state.quickPackageOutputPaths));
        return fallback;
      },
    },
    // A store that parses on read, as the production store does: every read
    // is a fresh copy, and it is counted.
    getProjects() {
      state.reads += 1;
      return JSON.parse(JSON.stringify(state.projects));
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractConstant('PROVENANCE_MANIFEST_FILENAME'),
    extractConstant('AUTO_CAPTURE_PACKAGE_OUTPUT_FOLDER_NAMES'),
    extractConstant('FIGMA_LOGICAL_FILE_ID_PREFIX'),
    // PR-4's exact-prefix check marks the lists getKnownPackageOutputPaths makes.
    'const resolvedPackageOutputPathLists = new WeakSet();',
    ...['isLogicalFigmaAssetFile', 'isDeferredFigmaAssetFile', 'getAutoCapturePathSegments', 'isLikelyDatedPackageFolderName', 'isPathInsideOrEqual', 'getKnownPackageOutputPaths',
      'isAutoCaptureExcludedPath', 'pruneExcludedAutoCapturedFiles'].map(extractTopLevelFunction),
    BASE_PRUNE,
    'globalThis.api = { pruneExcludedAutoCapturedFiles, basePruneExcludedAutoCapturedFiles, isAutoCaptureExcludedPath };',
  ].join('\n'), context);
  return context.api;
}

const row = (filePath, source = 'chokidar-add') => ({ path: filePath, name: path.basename(String(filePath)), source });
const keptPaths = project => project.files.map(file => (file ? file.path : null));

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-exclusion-')));
  fs.mkdirSync(path.join(root, 'out'));
  fs.mkdirSync(path.join(root, 'output'));
  fs.mkdirSync(path.join(root, 'out-real'));
  fs.symlinkSync(path.join(root, 'out-real'), path.join(root, 'link-out'));
  fs.writeFileSync(path.join(root, 'out', 'a.png'), 'a');
  fs.writeFileSync(path.join(root, 'output', 'a.png'), 'a');
  fs.writeFileSync(path.join(root, 'out-real', 'a.png'), 'a');
  const state = {
    reads: 0,
    projects: [
      { id: 'P1', outputPath: path.join(root, 'out') },
      { id: 'P2', outputPath: path.join(root, 'link-out') },
      { id: 'P3', outputPath: `${path.join(root, 'trailing')}/` },
      { id: 'P4', outputPath: '' },
      { id: 'P5' },
    ],
    quickPackageOutputPaths: [path.join(root, 'Quick'), 42, ''],
  };
  const files = [
    row(path.join(root, 'out')),                               // equal to an output folder
    row(path.join(root, 'out', 'a.png')),                      // inside it
    row(path.join(root, 'output', 'a.png')),                   // a sibling sharing the prefix
    row(path.join(root, 'link-out', 'a.png')),                 // through a symlinked output folder
    row(path.join(root, 'out-real', 'a.png')),                 // the symlink's real folder
    row(path.join(root, 'OUT', 'a.png')),                      // another case (case-insensitive volume)
    row(path.join(root, 'Out', 'A.PNG')),
    row(path.join(root, 'trailing', 'x.png')),                 // an output folder stored with a trailing slash
    row(path.join(root, 'Quick', 'q.png')),                    // a quick-package output
    row(path.join(root, 'quick', 'q.png')),
    row(path.join(root, 'missing', 'gone.png')),               // a path that does not exist
    row(path.join(root, 'out', 'missing.png')),                // a missing path inside an output folder
    row(path.join(root, 'work', 'crate-provenance.json')),     // the provenance manifest
    row(path.join(root, 'Brand_2026-01-01', 'x.png')),         // a dated package folder
    row(path.join(root, 'package outputs', 'x.png')),          // a package output folder name
    row(path.join(root, 'work', 'keep.png')),                  // an ordinary file
    row(path.join(root, 'out', 'manual.png'), 'manual'),       // manual rows are never pruned
    row(path.join(root, 'out', 'browse.png'), 'manual-browse'),
    row('', 'chokidar-add'),                                   // an empty path
    row('   ', 'figma-auto'),
    null,
    row(path.join(root, 'work', 'figma.png'), 'figma-auto'),
  ];
  return { root, state, files };
}

test('the prune keeps exactly the rows base keeps, for every exclusion case', () => {
  const { root, state, files } = fixture();
  try {
    const api = load(state);
    const base = { files: files.map(file => (file ? { ...file } : null)) };
    const head = { files: files.map(file => (file ? { ...file } : null)) };
    const baseChanged = api.basePruneExcludedAutoCapturedFiles(base);
    const baseReads = state.reads;
    state.reads = 0;
    const headChanged = api.pruneExcludedAutoCapturedFiles(head);
    assert.deepEqual(keptPaths(head), keptPaths(base), 'identical kept rows, in the same order');
    assert.equal(headChanged, baseChanged);
    // The cases mean what they say (base behavior, unchanged):
    const kept = new Set(keptPaths(head));
    for (const excluded of ['out', 'out/a.png', 'link-out/a.png', 'trailing/x.png', 'Quick/q.png', 'out/missing.png',
      'work/crate-provenance.json', 'Brand_2026-01-01/x.png', 'package outputs/x.png']) {
      assert.equal(kept.has(path.join(root, excluded)), false, `${excluded} is excluded`);
    }
    for (const included of ['output/a.png', 'out-real/a.png', 'OUT/a.png', 'Out/A.PNG', 'quick/q.png', 'missing/gone.png',
      'work/keep.png', 'out/manual.png', 'out/browse.png', 'work/figma.png']) {
      assert.equal(kept.has(path.join(root, included)), true, `${included} is kept`);
    }
    assert.ok(kept.has(null), 'an empty slot is kept, as before');
    // One store read per prune, where base read once per automatic row.
    const automatic = files.filter(file => file && file.source !== 'manual' && file.source !== 'manual-browse').length;
    assert.equal(baseReads, automatic);
    assert.equal(state.reads, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('each prune reads the store afresh: a folder packaged between two prunes is excluded by the second', () => {
  const { root, state } = fixture();
  try {
    const api = load(state);
    const target = path.join(root, 'later', 'x.png');
    const first = { files: [row(target)] };
    api.pruneExcludedAutoCapturedFiles(first);
    assert.deepEqual(keptPaths(first), [target]);
    state.projects.push({ id: 'P9', outputPath: path.join(root, 'later') });
    const second = { files: [row(target)] };
    api.pruneExcludedAutoCapturedFiles(second);
    assert.deepEqual(keptPaths(second), [], 'the new output folder is seen');
    assert.equal(state.reads, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a project with only manual rows (or none) reads nothing, as before', () => {
  const { root, state } = fixture();
  try {
    const api = load(state);
    const project = { files: [row(path.join(root, 'out', 'm.png'), 'manual'), row(path.join(root, 'out', 'b.png'), 'manual-browse'), null] };
    assert.equal(api.pruneExcludedAutoCapturedFiles(project), false);
    assert.equal(api.pruneExcludedAutoCapturedFiles({ files: [] }), false);
    assert.equal(api.pruneExcludedAutoCapturedFiles({}), false);
    assert.equal(state.reads, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a differential run over many generated paths agrees with base', () => {
  const { root, state } = fixture();
  try {
    const api = load(state);
    const parts = ['out', 'output', 'OUT', 'link-out', 'out-real', 'Quick', 'quick', 'trailing', 'work', 'Brand_2026-01-01',
      'package outputs', 'Crate Diagnostics', 'a', '..', '.', 'out.png', 'outx'];
    const leaves = ['a.png', 'crate-provenance.json', 'Crate-Provenance.JSON', 'x', ''];
    const files = [];
    for (const first of parts) for (const second of parts) for (const leaf of leaves) {
      files.push(row(path.join(root, first, second, leaf)));
    }
    const base = { files: files.map(file => ({ ...file })) };
    const head = { files: files.map(file => ({ ...file })) };
    api.basePruneExcludedAutoCapturedFiles(base);
    state.reads = 0;
    api.pruneExcludedAutoCapturedFiles(head);
    assert.deepEqual(keptPaths(head), keptPaths(base), `${files.length} paths`);
    assert.equal(state.reads, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
