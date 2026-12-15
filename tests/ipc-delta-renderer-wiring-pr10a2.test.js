'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

// Use the existing modeled DOM with the production renderer and listeners.
const rendererPath = path.join(__dirname, 'renderer-figma-scope.test.js');
const rendererSource = fs.readFileSync(rendererPath, 'utf8');
const fixtureEnd = rendererSource.indexOf('\ntest(');
assert.ok(fixtureEnd > 0);
const fixture = { require: Module.createRequire(rendererPath), __dirname, console, setTimeout, clearTimeout };
vm.runInNewContext(rendererSource.slice(0, fixtureEnd), fixture);
const settle = () => new Promise(resolve => setImmediate(resolve));

function rendererFixture(reads) {
  const handlers = {};
  const noop = () => {};
  const { document } = fixture.createInteractiveRendererDom();
  const renderer = fixture.loadRendererHelpers(document, { crate: {
    ...reads,
    onFilesUpdated: fn => { handlers.files = fn; },
    onPendingFilesUpdated: fn => { handlers.pending = fn; },
    onProjectUpdated: noop, onPackageTrigger: noop, onFigmaAuthError: noop,
    onFigmaScanStarted: noop, onFigmaScanComplete: noop, onFigmaScanError: noop,
  } });
  vm.runInContext(`
    state.projects = [{ id: 'a' }, { id: 'b' }];
    state.selectedProjectId = 'a';
    accountStatus = { canUseWorkspace: true, revision: 1, identity: { id: 'test-account' } };
    isTabActive = tab => tab === 'current-project';
    renderFiles = () => refreshes.push(state.selectedProjectId);
    setupMainProcessListeners();
  `, renderer);
  renderer.refreshes = [];
  return { renderer, ...handlers };
}

test('file events share one refresh across turns and retire revision state on switch and logout', async () => {
  const reads = [];
  const { renderer, files, pending } = rendererFixture({
    getProject: async id => { reads.push(id); return { id, name: id }; },
  });
  const event = { projectId: 'a', revision: 1 };
  files(event);
  await settle();
  pending(event);
  await settle();
  assert.deepEqual(reads, ['a']);
  assert.deepEqual(renderer.refreshes, ['a']);
  pending({ projectId: 'b', revision: 1 });
  await settle();
  files({ projectId: 'b', revision: 1 });
  files({ projectId: 'a', revision: 2 });
  await settle();
  assert.deepEqual(reads, ['a', 'b', 'a']);
  assert.deepEqual(renderer.refreshes, ['a', 'a']);
  renderer.setSelectedProject('b');
  files({ projectId: 'b', revision: 1 });
  await settle();
  assert.deepEqual(renderer.refreshes, ['a', 'a', 'b']);
  renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: false, identity: null });
  assert.equal(vm.runInContext('fileRefreshRevisions.size', renderer), 0);
});

test('one project stays targeted through overlap, late duplicates and an account revision reset', async () => {
  let calls = 0;
  const { renderer, files, pending } = rendererFixture({
    getProject: async id => ({ id, name: String(++calls) }),
  });
  files({ projectId: 'a', revision: 1 });
  files({ projectId: 'a', revision: 2 });
  await settle();
  pending({ projectId: 'a', revision: 1 });
  pending({ projectId: 'a', revision: 2 });
  await settle();
  assert.equal(calls, 2);
  assert.equal(vm.runInContext('state.projects[0].name', renderer), '2');
  renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: true, identity: { id: 'test-account' } });
  files({ projectId: 'a', revision: 1 });
  await settle();
  assert.equal(calls, 3);
});

test('a newer revision and another project during a targeted read both reach the follow-up', async () => {
  let release;
  let summaries = 0;
  const { renderer, files, pending } = rendererFixture({
    getProject: () => new Promise(resolve => { release = resolve; }),
    getProjectsSummary: async () => {
      summaries++;
      return [{ id: 'a', name: 'new' }, { id: 'b', name: 'other' }];
    },
  });
  files({ projectId: 'a', revision: 1 });
  files({ projectId: 'b', revision: 1 });
  pending({ projectId: 'b', revision: 1 });
  files({ projectId: 'a', revision: 2 });
  await settle();
  pending({ projectId: 'a', revision: 2 });
  release({ id: 'a', name: 'old' });
  await settle();
  assert.equal(summaries, 1);
  assert.equal(vm.runInContext('state.projects.map(p => p.name).join(",")', renderer), 'new,other');
  assert.deepEqual(renderer.refreshes, ['a', 'a']);
});

test('legacy getProjects-only renderer supports list reads and unrevisioned file events', async () => {
  let calls = 0;
  const { renderer, files, pending } = rendererFixture({
    getProjects: async () => { calls++; return [{ id: 'a' }]; },
  });
  assert.equal((await renderer.getAccountCurrentProjects())[0].id, 'a');
  files({ projectId: 'a' });
  pending({ projectId: 'a' });
  await settle();
  pending({ projectId: 'a' });
  await settle();
  assert.equal(calls, 3);
  assert.deepEqual(renderer.refreshes, ['a', 'a']);
});

// As in working-source-continuation-ipc, reuse the Electron harness and
// cleanup hooks without registering its unrelated tests.
const harnessPath = path.join(__dirname, 'provenance-dual-write.test.js');
const harness = fs.readFileSync(harnessPath, 'utf8')
  .replace("const test = require('node:test');",
    "const wiringTest = require('node:test'); const test = new Proxy(wiringTest, { apply() {} });")
  .replace('  clearFileVisualProjectCache() {', '  mainCrypto: crypto, invalidateProject(id) { clearFileVisualProjectCache(id); },\n  clearFileVisualProjectCache() {');
assert.ok(harness.includes('const wiringTest') && harness.includes('invalidateProject(id)'));
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + ipcCases.toString() + ')();\n', harnessPath);

function ipcCases() {
  wiringTest('preload reads preserve the full contract and enforce scoped, authorized summaries', async () => {
    let bridge;
    require('node:vm').runInNewContext(fs.readFileSync(path.join(MAIN_UNDER_TEST_ROOT, 'preload.js'), 'utf8'), {
      require: () => ({
        contextBridge: { exposeInMainWorld: (_, api) => { bridge = api; } },
        ipcRenderer: { invoke: callIpcRaw },
      }),
    });
    const { id } = await createProject('First');
    await createProject('Other');
    const hidden = path.join(TEST_HOME, 'Desktop', 'hidden.png');
    fs.writeFileSync(hidden, 'test');
    const stored = await setProjectFiles(id, { files: [
      { name: 'hidden.png', path: hidden, ext: '.png', source: 'illustrator-linked', appFamily: 'illustrator' },
    ] });
    const full = (await bridge.getProjects()).find(item => item.id === id);
    assert.ok(full.provenance);
    assert.equal(stored.files.length, 1);
    assert.equal(full.files.length, 0);
    const { provenance, ...expected } = full;
    assert.deepEqual((await bridge.getProjectsSummary()).find(item => item.id === id), expected);
    assert.deepEqual(await bridge.getProject(id), expected);
    assert.ok((await bridge.getProjects()).find(item => item.id === id).provenance);

    // Simulate the indexed store returning detached project records.
    const lookedUp = [];
    storeInstance.getProjectById = key => {
      lookedUp.push(key);
      return structuredClone(storeInstance.data.projects.find(item => item.id === key));
    };
    storeInstance.upsertProject = () => { throw new Error('unexpected normalization'); };
    storeInstance.getProjectOutputPaths = () => [];
    const allowed = testAccountSession.canUseWorkspace;
    try {
      for (const invalid of [null, {}, '', ' ', 'x'.repeat(129)]) assert.equal(await bridge.getProject(invalid), null);
      assert.deepEqual(await bridge.getProject(id), expected);
      assert.equal(await bridge.getProject('absent'), null);
      testAccountSession.canUseWorkspace = () => false;
      await assert.rejects(bridge.getProject(id), /Sign in/);
      await assert.rejects(bridge.getProjectsSummary(), /Sign in/);
      assert.deepEqual(lookedUp, [id, 'absent']);
    } finally {
      testAccountSession.canUseWorkspace = allowed;
      delete storeInstance.getProjectById;
      delete storeInstance.upsertProject;
      delete storeInstance.getProjectOutputPaths;
    }
  });

  wiringTest('workspace bounds concurrent stats, preserves order and only reuses equal revision inputs', async () => {
    const { id } = await createProject('Workspace');
    // Keep live watcher polls from invalidating the supposedly unchanged snapshot.
    await callIpcRaw('projects:pause', id);
    const files = Array.from({ length: 70 }, (_, i) => {
      const name = 'row-' + i + '.png';
      const filePath = path.join(TEST_HOME, 'Desktop', name);
      fs.writeFileSync(filePath, 'row');
      return { name, path: filePath, ext: '.png', source: 'user-added', addedAt: 123 };
    });
    await setProjectFiles(id, { files });
    const workspace = () => callIpcRaw('projects:get-asset-workspace', id);
    let active = 0, peak = 0, stats = 0, hashes = 0;
    let changedField = null;
    const originalStat = fs.promises.lstat;
    const originalHmac = metadataTestHooks.mainCrypto.createHmac;
    fs.promises.lstat = async (...args) => {
      if (!files.some(file => file.path === args[0])) return originalStat(...args);
      stats++;
      peak = Math.max(peak, ++active);
      try {
        await new Promise(resolve => setImmediate(resolve));
        const stat = await originalStat(...args);
        if (changedField && args[0] === files[0].path) stat[changedField] += 1n;
        return stat;
      } finally { active--; }
    };
    metadataTestHooks.mainCrypto.createHmac = (...args) => {
      const hmac = originalHmac(...args);
      const update = hmac.update;
      hmac.update = function (data, ...rest) {
        if (typeof data === 'string' && data.startsWith(id + '\0') && data.includes('\0hydrated\0')) hashes++;
        return update.call(this, data, ...rest);
      };
      return hmac;
    };
    try {
      const [first, concurrent] = await Promise.all([workspace(), workspace()]);
      assert.ok(peak > 1 && peak <= 32, 'peak ' + peak);
      assert.deepEqual(first.files.map(row => row.name), files.map(row => row.name));
      assert.deepEqual(concurrent.files, first.files);
      assert.ok(hashes >= files.length);
      hashes = stats = 0;
      const second = await workspace();
      assert.equal(stats, files.length);
      assert.equal(hashes, 0);
      assert.deepEqual(second.files, first.files);
      fs.appendFileSync(files[0].path, 'changed');
      const changed = await workspace();
      assert.equal(hashes, 1);
      assert.equal(changed.files[0].visualIdentity, first.files[0].visualIdentity);
      assert.notEqual(changed.files[0].visualRevision, first.files[0].visualRevision);
      metadataTestHooks.invalidateProject(id);
      hashes = 0;
      assert.deepEqual((await workspace()).files, changed.files);
      assert.equal(hashes, files.length);
      for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
        changedField = field;
        hashes = 0;
        const modified = await workspace();
        assert.equal(hashes, 1, field);
        assert.notEqual(modified.files[0].visualRevision, changed.files[0].visualRevision, field);
        changedField = null;
        assert.equal((await workspace()).files[0].visualRevision, changed.files[0].visualRevision);
      }
      fs.unlinkSync(files[0].path);
      const missing = await workspace();
      assert.notEqual(missing.files[0].visualRevision, changed.files[0].visualRevision);
      assert.equal(missing.files[1].visualRevision, changed.files[1].visualRevision);
    } finally {
      fs.promises.lstat = originalStat;
      metadataTestHooks.mainCrypto.createHmac = originalHmac;
    }
  });
}
