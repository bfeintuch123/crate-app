'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { CrateSqliteStore } = require('../parsers/sqlite-store');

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

function projectStore(t, project) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'font-project-')));
  const db = new CrateSqliteStore({ userDataRealPath: dir });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.upsertProject(project);
  return db;
}

function fixture(t, selected = [true, true, true]) {
  const inputs = selected.map((selectedInPackageReview, index) => {
    const name = `font-${index}.otf`;
    return { sourcePath: name, rawName: name, outputName: name, relativePath: name, selectedInPackageReview };
  });
  const state = {
    id: 'project', store: projectStore(t, { id: 'project' }), reads: 0, checked: [], reached: [],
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

test('Package reads one stable project but checks every review-selected font', async t => {
  const state = fixture(t, [false, true, undefined, false, true]);
  await loop.runInNewContext(state);
  assert.equal(state.reads, 1);
  assert.deepEqual(state.checked, ['font-1.otf', 'font-2.otf', 'font-4.otf']);
  assert.equal(state.reached.length, 5);
});

test('Package skips project reads for unselected fonts and stops before checking a stale input', async t => {
  const state = fixture(t, [false, false, true]);
  state.abortStalePackage = async () => state.reached.length === 2 ? 'stale' : null;
  assert.equal(await loop.runInNewContext(state), 'stale');
  assert.equal(state.reads, 0);
  assert.deepEqual(state.checked, []);
  assert.deepEqual(state.reached, ['font-0.otf', 'font-1.otf']);
});

test('a new exclusion after a wait stops the next selected font before the byte gate', async t => {
  for (const change of ['revision', 'store', 'legacy', 'revision only', 'failed guard']) {
    const state = fixture(t);
    const db = state.store;
    const revision = db.getProjectRevisionById(state.id);
    if (change === 'legacy' || change === 'revision only') {
      state.store = {
        getProjectById: id => db.getProjectById(id),
        upsertProject: project => db.upsertProject(project),
      };
      if (change === 'revision only') state.store.getProjectRevisionById = () => revision;
    }
    state.abortStalePackage = async () => {
      if (state.reached.length !== 1) return;
      const next = { id: state.id, excludedAssetKeys: ['font-1.otf'] };
      if (change === 'store') {
        state.store = projectStore(t, next);
        assert.equal(state.store.getProjectRevisionById(state.id), revision);
      } else {
        db.upsertProject(next);
        if (change === 'failed guard') db.getProjectRevisionById = () => { throw Error('unavailable'); };
      }
    };
    await assert.rejects(loop.runInNewContext(state), state.PackageReviewChangedError, change);
    assert.deepEqual(state.reached, ['font-0.otf'], change);
    assert.equal(state.reads, 2, change);
  }
});

test('Package reads again for unsafe revisions, expiring cooldowns and failed-source recovery', async t => {
  for (const [reason, configure] of Object.entries({
    unsafe: db => { db.getProjectRevisionById = () => Number.MAX_SAFE_INTEGER + 1; },
    cooldown: db => db.upsertProject({ id: 'project', figmaSession: { rateLimitRetryAt: Date.now() + 60000 } }),
    recovery: db => db.upsertProject({ id: 'project', assetBaseline: { failedRequiredSources: [{}] } }),
  })) {
    const state = fixture(t);
    configure(state.store);
    await loop.runInNewContext(state);
    assert.equal(state.reads, 3, reason);
    assert.equal(state.checked.length, 3, reason);
  }
});

test('a replacement with the same ID and revision cannot authorize a newly excluded font', async t => {
  const state = fixture(t, [true, false, true]);
  const db = state.store;
  const revision = db.getProjectRevisionById(state.id);
  state.abortStalePackage = async () => {
    if (state.reached.length !== 1) return;
    await Promise.resolve();
    db.delete('projects');
    db.upsertProject({ id: state.id, excludedAssetKeys: ['font-1.otf'] });
    // SQLite normally advances this number. Inject a repeated value after replacement.
    db.getProjectRevisionById = () => revision;
    state.manifest.plan.fonts.inputs[1].selectedInPackageReview = true;
  };
  await assert.rejects(loop.runInNewContext(state), state.PackageReviewChangedError);
  assert.deepEqual(state.reached, ['font-0.otf']);
  assert.equal(state.reads, 2);
});

test('a failed, missing or mismatched full read cannot authorize a selected font', async t => {
  for (const failure of ['throw', 'missing', 'wrong ID']) {
    const state = fixture(t);
    state.abortStalePackage = async () => {
      if (state.reached.length !== 1) return;
      state.store.upsertProject({ id: state.id, excludedAssetKeys: ['font-1.otf'] });
      state.store.getProjectById = () => {
        if (failure === 'throw') throw Error('read failed');
        return failure === 'missing' ? null : { id: 'another' };
      };
    };
    await assert.rejects(loop.runInNewContext(state), failure === 'throw' ? /read failed/ : state.PackageReviewChangedError);
    assert.deepEqual(state.reached, ['font-0.otf'], failure);
  }
});

test('an exclusion written during the project read is checked before copying that font', async t => {
  const state = fixture(t);
  const db = state.store;
  const read = db.getProjectById.bind(db);
  db.getProjectById = id => {
    const project = read(id);
    if (state.reads === 1) db.upsertProject({ id, excludedAssetKeys: ['font-0.otf'] });
    return project;
  };
  await assert.rejects(loop.runInNewContext(state), state.PackageReviewChangedError);
  assert.deepEqual(state.reached, []);
  assert.equal(state.reads, 2);
});

test('a project that keeps changing during the full read stops Package after one retry', async t => {
  const state = fixture(t);
  const db = state.store;
  const read = db.getProjectById.bind(db);
  db.getProjectById = id => {
    const project = read(id);
    db.upsertProject({ id, changed: state.reads });
    return project;
  };
  await assert.rejects(loop.runInNewContext(state), state.PackageReviewChangedError);
  assert.equal(state.reads, 2);
  assert.deepEqual(state.reached, []);
});
