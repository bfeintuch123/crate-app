'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run Package up to the font byte gate. Simulate each wait and observe the
// project reads separately from the per-input exclusion decisions.
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const start = main.indexOf('let fontFileCount = 0;');
const end = main.indexOf('const { buffer, mode } = readGatedFontForPackaging(', start);
assert.ok(start >= 0 && end > start);
const loop = new vm.Script(`(async () => {
  ${main.slice(start, end)}
      reached.push(input.sourcePath);
    }
  }
})()`);

function fixture(selected = [true, true, true]) {
  const inputs = selected.map((selectedInPackageReview, index) => {
    const name = `font-${index}.otf`;
    return { sourcePath: name, rawName: name, outputName: name, relativePath: name, selectedInPackageReview };
  });
  const state = {
    id: 'project', project: { id: 'project' }, revision: 1, reads: 0, checked: [], reached: [],
    store: {
      getProjectRevisionById: () => state.revision,
      getProjectById: () => structuredClone(state.project),
      upsertProject() {},
    },
    getProjectByIdFast(id) {
      state.reads++;
      return state.store.getProjectById(id);
    },
    isFontPathAssetExcluded(project, sourcePath) {
      state.checked.push(sourcePath);
      return project?.excludedAssetKeys?.includes(sourcePath);
    },
    PackageReviewChangedError: class extends Error {},
    manifest: { plan: { fonts: { inputs } } },
    outputAllocator: { reserveGroupedOutputName: name => name },
    getOutputRelativePath: name => name,
    abortStalePackage: async () => null,
  };
  return state;
}

test('Package reads one stable project but checks every review-selected font', async () => {
  const state = fixture([false, true, undefined, false, true]);
  await loop.runInNewContext(state);
  assert.equal(state.reads, 1);
  assert.deepEqual(state.checked, ['font-1.otf', 'font-2.otf', 'font-4.otf']);
  assert.equal(state.reached.length, 5);
});

test('Package skips project reads for unselected fonts and stops before checking a stale input', async () => {
  const state = fixture([false, false, true]);
  state.abortStalePackage = async () => state.reached.length === 2 ? 'stale' : null;
  assert.equal(await loop.runInNewContext(state), 'stale');
  assert.equal(state.reads, 0);
  assert.deepEqual(state.checked, []);
  assert.deepEqual(state.reached, ['font-0.otf', 'font-1.otf']);
});

test('a new exclusion after a wait stops the next selected font before the byte gate', async () => {
  for (const change of ['revision', 'store', 'during read']) {
    const state = fixture();
    const exclude = () => { state.project.excludedAssetKeys = ['font-1.otf']; };
    if (change === 'during read') {
      const read = state.store.getProjectById;
      state.store.getProjectById = () => {
        const project = read();
        if (state.reads === 1) {
          exclude();
          state.revision++;
        }
        return project;
      };
    } else {
      state.abortStalePackage = async () => {
        if (state.reached.length === 1) {
          exclude();
          if (change === 'store') state.store = { ...state.store };
          else state.revision++;
        }
      };
    }
    await assert.rejects(loop.runInNewContext(state), state.PackageReviewChangedError, change);
    assert.deepEqual(state.reached, ['font-0.otf'], change);
    assert.equal(state.reads, 2, change);
  }
});

test('Package keeps reading when identity, revision or normalization is uncertain', async () => {
  for (const [reason, configure] of Object.entries({
    legacy: s => { delete s.store.getProjectRevisionById; },
    unavailable: s => { s.store.getProjectRevisionById = () => { throw Error('unavailable'); }; },
    unsafe: s => { s.revision = Number.MAX_SAFE_INTEGER + 1; },
    missing: s => { s.project = null; },
    mismatch: s => { s.project.id = 'other'; },
    cooldown: s => { s.project.figmaSession = { rateLimitRetryAt: Date.now() + 60000 }; },
    recovery: s => { s.project.assetBaseline = { failedRequiredSources: [{}] }; },
  })) {
    const state = fixture();
    configure(state);
    await loop.runInNewContext(state);
    assert.equal(state.reads, 3, reason);
    assert.equal(state.checked.length, 3, reason);
  }
});
