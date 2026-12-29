'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');

// Share the renderer fixture without registering the other file's tests.
const sharedPath = path.join(__dirname, 'renderer-figma-scope.test.js');
const shared = fs.readFileSync(sharedPath, 'utf8');
const fixtureEnd = shared.indexOf('\ntest(');
assert.ok(fixtureEnd > 0);
const scope = { require: createRequire(sharedPath), __dirname, console, setTimeout, clearTimeout };
vm.runInNewContext(shared.slice(0, fixtureEnd), scope);

function assets(count, prefix = 'asset') {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}-${index}.png`, ext: '.png', projectRole: 'asset', assetOrigin: 'added',
    included: true, visualIdentity: `${prefix}-${index}`, visualRevision: 'v1',
  }));
}

function sources(count) {
  return assets(count, 'source').map((file, index) => ({
    ...file, name: `source-${index}.ai`, ext: '.ai', projectRole: 'source', protectedSource: true,
    sourceSelection: 'selected', selectionRevision: 1,
  }));
}

function fixture(files, pendingFiles = []) {
  const { elements, document } = scope.createInteractiveRendererDom();
  const project = { id: 'synthetic', name: 'Synthetic', status: 'paused', files, pendingFiles, excludedAssetKeys: [] };
  const workspace = { projectId: project.id, files, pendingFiles };
  const frames = [];
  const renderer = scope.loadRendererHelpers(document, {
    crate: { getAssetWorkspace: async () => workspace, resolveWorkingFileChoice: async () => ({ success: true }) },
    requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
    // Deliberately deliver even cancelled frames to exercise ownership checks.
    cancelAnimationFrame() {},
  });
  renderer.project = project;
  const evaluate = code => vm.runInContext(code, renderer);
  evaluate(`state.projects = [project]; state.selectedProjectId = project.id; state.assetReviewOpen = true;
    accountStatus = {revision: 1, canUseWorkspace: true, identity: {id: 'fixture'}};`);
  const list = document.querySelector('#added-assets-list');
  list.clientHeight = 460;
  const flush = () => frames.splice(0).forEach(callback => callback());
  const scroll = (element, top) => {
    element.scrollTop = top;
    element.dispatchEvent('scroll');
    flush();
  };
  return { renderer, document, elements, workspace, list, frames, evaluate, flush, scroll };
}

function verifyRows(list, total, prefix = 'asset') {
  const seen = new Set();
  for (const row of list.children) {
    const index = Number(row.dataset.assetIndex);
    assert.equal(row.dataset.renderKey, `visual:${prefix}-${index}`);
    assert.equal(row.style.top, `${index * 58}px`);
    assert.equal(row.getAttribute('aria-posinset'), String(index + 1));
    assert.equal(row.getAttribute('aria-setsize'), String(total));
    assert.equal(seen.has(index), false);
    seen.add(index);
  }
  const top = list.scrollTop || 0;
  const end = Math.min(total, Math.ceil((top + (list.clientHeight || 348)) / 58));
  for (let i = Math.floor(top / 58); i < end; i++) assert.ok(seen.has(i), `missing visible index ${i}`);
  assert.equal(list.style['--asset-review-logical-height'], `${total * 58}px`);
}

test('Working Files mounts 100 tracks, windows 101 and restores normal flow while Review stays bounded', async () => {
  const f = fixture([...sources(100), ...assets(100)]);
  await f.renderer.renderFiles();
  const working = f.elements['working-assets-list'];
  assert.equal(working.children.length, 100);
  assert.equal(working.children[0].dataset.assetIndex, undefined);
  assert.equal(f.list.children.length, 20);
  verifyRows(f.list, 100);
  f.workspace.files = [...sources(101), ...assets(101)];
  await f.renderer.renderFiles();
  assert.ok(working.children.length < 36);
  assert.ok(f.list.children.length < 36);
  f.workspace.files = [...sources(100), ...assets(100)];
  await f.renderer.renderFiles();
  assert.equal(working.children.length, 100);
  assert.equal(working.__workingWindow, undefined);
  assert.equal(working.children[0].style.marginBottom || '', '');
  assert.equal(working.children[0].getAttribute('aria-setsize'), undefined);
  assert.equal(f.list.children.length, 20);
  assert.equal(f.list.listeners.scroll.length, 1);
});

test('500 review rows scroll synchronously, retain keyboard focus and selection, and reset on filtering', async () => {
  const files = assets(500);
  for (let i = 0; i < 160; i++) files[i].included = false;
  const f = fixture(files);
  f.list.clientHeight = 0;
  await f.renderer.renderFiles();
  const row = f.list.children[3];
  row.focus();
  row.dispatchEvent({ type: 'keydown', key: 'Enter', target: row, preventDefault() {} });
  f.list.scrollTop = 300 * 58;
  f.list.dispatchEvent('scroll');
  f.list.dispatchEvent('scroll');
  assert.equal(f.frames.length, 0);
  verifyRows(f.list, 500);
  assert.equal(f.document.activeElement, row);
  assert.equal(row.isConnected, true);
  f.elements['asset-review-search'].focus();
  f.scroll(f.list, 400 * 58);
  assert.equal(row.isConnected, false);
  f.evaluate("state.assetReviewFilter = 'excluded'; applyAssetReviewFilter()");
  assert.equal(f.list.scrollTop, 0);
  verifyRows(f.list, 160);
  assert.equal(f.list.children[3].getAttribute('aria-selected'), 'true');
  f.evaluate("state.assetReviewQuery = 'asset-144.png'; applyAssetReviewFilter()");
  assert.equal(f.list.children.length, 1);
  assert.equal(f.list.children[0].dataset.renderKey, 'visual:asset-144');
  assert.equal(f.list.children[0].getAttribute('aria-setsize'), '1');
  f.evaluate("state.assetReviewQuery = ''; state.assetReviewFilter = 'all'; applyAssetReviewFilter()");
  for (const index of [490, 160, 0]) {
    f.scroll(f.list, index * 58);
    verifyRows(f.list, 500);
  }
});

function countSearches(renderer) {
  let calls = 0;
  const searchText = renderer.getAssetReviewSearchText;
  renderer.getAssetReviewSearchText = file => {
    calls++;
    return searchText(file);
  };
  return () => calls;
}

test('Review Assets searches grouped and standalone assets once per input and keeps the flat fallback', async () => {
  const grouped = assets(40, 'grouped').map(file => ({
    ...file, assetOrigin: 'existing', requiredSourceIdentities: ['source-0'],
  }));
  const f = fixture([...sources(1), ...grouped, ...assets(40)]);
  f.renderer.setupEventListeners();
  await f.renderer.renderFiles();
  const search = f.elements['asset-review-search'];
  const type = value => {
    search.value = value;
    search.dispatchEvent({ type: 'input', target: search });
  };
  const calls = countSearches(f.renderer);
  // A miss mounts no new rows, so only filtering builds search text.
  type('absent');
  assert.equal(calls(), 81, '80 assets and the working file');
  assert.equal(f.elements['asset-review-empty'].classList.contains('hidden'), false);
  type('  -39.PNG  ');
  const nested = f.elements['working-assets-list'].querySelector('.working-source-assets');
  assert.equal(nested.children[0].dataset.renderKey, 'visual:grouped-39');
  assert.equal(f.list.children[0].dataset.renderKey, 'visual:asset-39');
  assert.equal(f.elements['existing-assets-list'].children.length, 0);
  f.evaluate('state.projects = []');
  type('grouped-7.png');
  assert.equal(f.elements['existing-assets-list'].children[0].dataset.renderKey, 'visual:grouped-7');
  assert.equal(f.list.children.length, 0);
});

test('Excluded stops the section check on the first match and still finds late matches', async () => {
  const f = fixture(assets(40).map(file => ({ ...file, included: false, excluded: true })));
  const section = f.document.getElementById('added-assets-section');
  section.appendChild(f.list);
  await f.renderer.renderFiles();
  const calls = countSearches(f.renderer);
  f.evaluate("state.assetReviewFilter = 'excluded'; state.assetReviewQuery = 'asset'; applyAssetReviewFilter()");
  assert.equal(calls(), 41, 'one section match plus the full list');
  assert.equal(section.classList.contains('filtered-out'), false);
  verifyRows(f.list, 40);
  f.evaluate("state.assetReviewQuery = 'absent'; applyAssetReviewFilter()");
  assert.equal(section.classList.contains('filtered-out'), true);
  assert.equal(f.list.children.length, 0);
  f.evaluate("state.assetReviewQuery = 'asset-39.png'; applyAssetReviewFilter()");
  assert.equal(section.classList.contains('filtered-out'), false);
  assert.equal(f.list.children[0].dataset.renderKey, 'visual:asset-39');
  assert.equal(f.list.children[0].getAttribute('aria-setsize'), '1');
});

test('40 pending decisions plus one other row stay windowed', async () => {
  const pending = assets(41, 'pending').map((file, index) => ({
    ...file, captureState: index === 40 ? 'observed' : 'pending',
  }));
  const f = fixture([], pending);
  const list = f.document.querySelector('#pending-file-list');
  list.clientHeight = 460;
  await f.renderer.renderFiles();
  assert.equal(list.children.length, 20);
  verifyRows(list, 41, 'pending');
});

test('Review reaches index 262 on scroll dispatch after reopening', async () => {
  const f = fixture(assets(263));
  await f.renderer.renderFiles();
  f.renderer.closeAssetReviewWorkspace();
  f.renderer.openAssetReviewWorkspace();
  f.list.scrollTop = 263 * 58;
  f.list.dispatchEvent({ type: 'scroll' });
  assert.equal(f.list.children.at(-1).dataset.assetIndex, '262');
  assert.equal(f.list.scrollTop, 263 * 58 - 460);
  verifyRows(f.list, 263);
});

for (const review of [false, true]) for (const required of [false, true]) {
  test(`nested 500-row end scroll before any animation frame, review=${review}, required=${required}`, async () => {
    const working = sources(2);
    working[1].sourceSelection = 'excluded';
    working[1].included = false;
    const dependencies = assets(500).map(file => ({
      ...file, assetOrigin: 'existing', currentWorkingSources: [{ identity: 'source-0', name: working[0].name }],
      includedAsDependency: required, linked: required, requiredBy: required ? [working[0].name] : [],
    }));
    const f = fixture([...working, ...dependencies]);
    f.renderer.window.crate.setWorkingSourceSelection = async () => ({ success: false });
    await f.renderer.renderFiles();
    if (review) f.renderer.openAssetReviewWorkspace();
    else f.renderer.closeAssetReviewWorkspace();
    const [selected, excluded] = f.elements[review ? 'working-assets-list' : 'project-file-list'].children;
    const nested = selected.querySelector('.working-source-assets');
    const restore = excluded.querySelector('.working-source-action');
    restore.focus();
    nested.clientHeight = 460;
    f.scroll(nested, 0);
    assert.equal(nested.children.length, 20);
    nested.scrollHeight = parseInt(nested.style['--asset-review-logical-height'], 10);
    assert.equal(nested.scrollHeight, 29000);
    assert.equal(nested.children[0].dataset.assetIndex, '0');
    nested.scrollTop = nested.scrollHeight;
    nested.dispatchEvent({ type: 'scroll' });
    // The browser probe waits for a timer. No animation frame is guaranteed.
    const last = nested.children.at(-1);
    assert.equal(last.dataset.assetIndex, '499');
    assert.equal(parseInt(last.style.top, 10) + 58, nested.scrollTop + nested.clientHeight);
    assert.ok(nested.children.length <= 36);
    assert.equal(f.document.activeElement, restore);
    verifyRows(nested, 500);
    f.flush();
    assert.equal(nested.children.at(-1), last);
  });
}

test('working windows preserve expanded watch, focused choice, nested ownership and full logical order', async () => {
  const dependencies = assets(500);
  for (const file of dependencies) file.requiredSourceIdentities = ['source-0'];
  const f = fixture([...sources(500), ...dependencies]);
  f.workspace.workingFileChoices = { version: 1, choices: [{
    id: 'decision', revision: 'v1', ready: true, source: { visualIdentity: 'source-1', name: 'source-1.ai' },
  }] };
  await f.renderer.renderFiles();
  const list = f.elements['working-assets-list'];
  const [first, second] = list.children;
  const watch = first.querySelector('.working-source-watch');
  watch.open = true;
  const nested = first.querySelector('.working-source-assets');
  verifyRows(nested, 500);
  const question = second.querySelector('.working-file-choice-question');
  question.focus();
  f.scroll(f.elements['app-content'], 300 * 84);
  assert.ok(list.children.length <= 36);
  assert.equal(list.children[0], first);
  assert.equal(list.children[1], second);
  assert.equal(f.document.activeElement, question);
  assert.equal(watch.open, true);
  assert.ok(list.children.some(row => row.dataset.renderKey === 'visual:source-300'));
  assert.ok(parseFloat(list.children[3].style.marginTop) > 0);
  assert.ok(parseFloat(list.children.at(-1).style.marginBottom) > 0);
  assert.equal(list.children.at(-1).getAttribute('aria-setsize'), '500');
  await f.renderer.renderFiles();
  assert.equal(f.document.activeElement, question);
  f.evaluate("state.assetReviewQuery = 'asset-499.png'; applyAssetReviewFilter()");
  assert.equal(list.children.length, 1);
  assert.equal(nested.children[0].dataset.renderKey, 'visual:asset-499');
  assert.equal(f.elements['added-assets-list'].children.length, 0);
});

test('pending and working windows retire queued callbacks on project switch and sign-out', async () => {
  const pending = assets(500, 'pending').map(file => ({ ...file, captureState: 'pending' }));
  const f = fixture([...sources(500), ...assets(500)], pending);
  await f.renderer.renderFiles();
  const list = f.elements['pending-file-list'];
  f.scroll(list, 280 * 58);
  verifyRows(list, 500, 'pending');
  for (const change of [() => f.renderer.setSelectedProject('other'),
    () => f.renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: false, identity: null })]) {
    list.dispatchEvent('scroll');
    f.elements['app-content'].dispatchEvent('scroll');
    f.list.dispatchEvent('scroll');
    change();
    f.flush();
    for (const surface of [list, f.list, f.elements['working-assets-list'], f.elements['project-file-list']]) {
      assert.equal(surface.children.length, 0);
      assert.equal(surface.scrollTop, 0);
      assert.equal(surface.__assetReviewVirtualState, undefined);
      assert.equal(surface.__workingWindow, undefined);
      assert.equal(surface.listeners.scroll?.length || 0, 0);
    }
    assert.equal(f.elements['app-content'].listeners.scroll.length, 0);
    if (f.evaluate('state.selectedProjectId') === 'other') {
      f.renderer.setSelectedProject('synthetic');
      await f.renderer.renderFiles();
    }
  }
});

function nodeCount(element) {
  return 1 + element.children.reduce((sum, child) => sum + nodeCount(child), 0);
}

test('5,000-row synthetic workspace render, refresh and full scroll traversal', async t => {
  const f = fixture(assets(5000));
  let scans = 0;
  const hasContext = f.renderer.projectHasFigmaContext;
  f.renderer.projectHasFigmaContext = project => { scans++; return hasContext(project); };
  const start = performance.now();
  await f.renderer.renderFiles();
  const renderMs = performance.now() - start;
  const initialRows = f.list.children.length;
  const initialNodes = nodeCount(f.list);
  assert.equal(f.elements['added-assets-count'].textContent, '5000');
  assert.equal(f.list.style.height, '290000px');
  f.workspace.files = f.workspace.files.map((file, i) => i === 2 ? { ...file, name: 'Updated.png' } : file);
  const update = performance.now();
  await f.renderer.renderFiles();
  const updateMs = performance.now() - update;
  assert.equal(f.list.children[2].querySelector('.app-file-name').textContent, 'Updated.png');
  t.diagnostic(JSON.stringify({ renderMs, updateMs, initialRows, initialNodes,
    updatedRows: f.list.children.length, updatedNodes: nodeCount(f.list) }));
  const keys = new Set();
  for (let index = 0; index <= 5000; index += 8) {
    f.scroll(f.list, index * 58);
    verifyRows(f.list, 5000);
    assert.ok(f.list.children.length <= 36);
    for (const row of f.list.children) keys.add(row.dataset.renderKey);
  }
  assert.equal(keys.size, 5000);
  assert.ok(scans < 20, 'project-wide context must not be rescanned per asset or scroll');
  f.scroll(f.list, 0);
  verifyRows(f.list, 5000);
});

test('measured tracks account for tall rows, resize, sorting and stale tab frames', async () => {
  const f = fixture(sources(500));
  const observers = [];
  f.renderer.window.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  };
  const page = f.elements['app-content'];
  page.clientHeight = 420;
  page.getBoundingClientRect = () => ({ top: 20 });
  const list = f.document.querySelector('#working-assets-list');
  list.getBoundingClientRect = () => ({ top: 220 - (page.scrollTop || 0) });
  await f.renderer.renderFiles();
  const first = list.children[0];
  const observer = observers.find(item => item.targets.has(first));
  assert.ok(observer);
  first.getBoundingClientRect = () => ({ height: 412 });
  observer.callback();
  f.flush();
  page.scrollTop = 200 + 84 * 200 + 336;
  page.dispatchEvent('scroll');
  page.dispatchEvent('scroll');
  assert.equal(f.frames.length, 2, 'one frame per working surface');
  f.flush();
  assert.equal(list.children[0].dataset.assetIndex, '194');
  assert.equal(list.children[0].style.marginTop, `${84 * 194 + 336}px`);
  assert.equal(observer.targets.has(first), false);
  f.workspace.workingSourceDisplayOrder = ['source-499'];
  f.scroll(page, 0);
  await f.renderer.renderFiles();
  assert.equal(list.children[0].dataset.renderKey, 'visual:source-499');
  page.scrollTop = 21000;
  page.dispatchEvent('scroll');
  f.renderer.switchTab('projects');
  f.flush();
  assert.equal(list.children[0].dataset.renderKey, 'visual:source-499');
  await f.renderer.switchTab('current-project');
  assert.ok(list.children.some(row => Number(row.dataset.assetIndex) > 200));
  assert.equal(page.listeners.scroll.length, 2, 'one per working surface');
  f.renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: true, identity: { id: 'other' } });
  assert.ok(observers.every(item => !item.targets.size));
  assert.equal(list.children.length, 0);
});

test('an offscreen duplicate cannot inherit source focus or ownership', async () => {
  const files = sources(500);
  const [asset] = assets(1);
  asset.requiredSourceIdentities = ['source-0'];
  const f = fixture([...files, asset]);
  await f.renderer.renderFiles();
  const list = f.elements['working-assets-list'];
  const old = list.children[0].querySelector('.working-source-watch');
  old.open = true;
  old.children[0].focus();
  f.workspace.files = [...files, { ...files[0], name: 'duplicate.ai' }, asset];
  await f.renderer.renderFiles();
  assert.equal(old.isConnected, false);
  assert.equal(f.document.activeElement, f.document.body);
  assert.equal(list.children[0].querySelector('.working-source-watch').open, false);
  assert.equal(f.list.children[0].dataset.renderKey, 'visual:asset-0');
});

test('working action focus follows a source moved offscreen by sorting', async () => {
  const f = fixture(sources(500));
  f.renderer.window.crate.setWorkingSourceSelection = async () => ({ success: true });
  await f.renderer.renderFiles();
  const list = f.elements['working-assets-list'];
  f.workspace.files[0].sourceSelection = 'excluded';
  await f.renderer.renderFiles();
  assert.ok(!list.children.some(row => row.dataset.workingSourceIdentity === 'source-0'));
  f.renderer.focusWorkingSourceControl('source-0');
  assert.equal(f.document.activeElement.dataset.sourceIdentity, 'source-0');
  assert.equal(f.document.activeElement.parentElement.dataset.assetIndex, '499');
  assert.ok(list.children.length <= 36);
});
