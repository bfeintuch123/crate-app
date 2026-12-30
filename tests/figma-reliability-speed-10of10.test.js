'use strict';

// Exercise the same main-process IPC, parser, stream reader and disk cache
// as the SFI integration tests. Only the account, desktop and HTTP are synthetic.
// Run again with CRATE_SFI_BACKEND=sqlite to exercise the other project store.
// This file runs half of the tests and .part-2 the rest; CRATE_TEST_SLICE=all runs every one.
const test = require('./test-slice-helper').sliceTest(require('node:test'), 'figma-reliability-speed-10of10', 2);
const { AsyncLocalStorage } = require('node:async_hooks');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { Readable } = require('node:stream');
const { crc32, deflateSync } = require('node:zlib');

// Expose the real scheduler's timer callback and pending work, without waiting
// a minute per poll or guessing when a queued write will be visible.
const compile = Module.prototype._compile;
const main = require.resolve('../main');
let h;
try {
  Module.prototype._compile = function (source, filename) {
    if (filename === main) source += `
      globalThis.__figmaReliability = {
        scheduler: figmaRequestScheduler,
        progressPending: id => !!figmaScanProgressState.get(id)?.timer,
        pendingScan: id => figmaPendingCommits.get(id)?.scanResult?.scopeEntries,
        forgetSummaries: forgetFigmaDocumentSummaries,
        // What a new process no longer knows. Only SQLite still has the scans.
        restart() {
          forgetFigmaDocumentSummaries();
          clearFigmaWrittenReadSequences();
          dropFigmaFacts();
          figmaPackageTransferBlocks.clear();
          figmaScanStateMemoryRows.clear();
        },
        clearDeferredLinks: clearFigmaDeferredUrlCache,
        forgetFacts: dropFigmaFacts,
        onceReadNumbered(id, fn) {
          const { set } = figmaWrittenReadSequences;
          figmaWrittenReadSequences.set = function (key, ...args) {
            if (JSON.parse(key)[0] === id) {
              delete figmaWrittenReadSequences.set;
              queueMicrotask(fn);
            }
            return set.call(this, key, ...args);
          };
        },
        keptDocument: id => [...figmaDocumentSummaries].find(([key]) => JSON.parse(key)[0] === id)?.[1],
        clearRequestState: clearFigmaRequestState,
        reconnectDuringDiscovery(id, onChange) {
          const checks = figmaPackageAssetChecks;
          const remove = checks.delete;
          checks.delete = function (key) {
            const deleted = remove.call(this, key);
            if (key === id && deleted) {
              delete checks.delete;
              queueMicrotask(() => { advanceFigmaConnectionGeneration(); onChange(); });
            }
            return deleted;
          };
        },
        resetUsage: () => store.set('usage', { ...store.get('usage'), packagesThisMonth: 0 }),
        stateStore: () => getFigmaScanStateStore(),
        projectStore: () => store,
        scanInFlight, advanceFigmaScopeRevision, classifyLiveObservedFile,
        signatureTools: { getPackageSelectionInputSignature, getIllustratorScopedProjectView,
          getIllustratorActivationScope, normalizeTrackedFilePath },
        busy: id => figmaManualScanInFlight.has(id) || figmaInProgress.has(id) ||
          figmaPendingCommits.has(id) || figmaFirstImportRuns.has(id) ||
          figmaFirstImportPendingEffectRuns.has(id) || figmaHydrationRuns.has(id) ||
          scanInFlight.has(id) || figmaRescanAfterLinkChange.has(id) || figmaUnlinkCleanupJobs.has(id)
      };`;
    return compile.call(this, source, filename);
  };
  h = require('./figma-sfi-harness');
} finally {
  Module.prototype._compile = compile;
}
const { busy, progressPending, scheduler, pendingScan, forgetSummaries, restart, clearDeferredLinks, forgetFacts, onceReadNumbered, keptDocument,
  clearRequestState, reconnectDuringDiscovery, resetUsage, stateStore, projectStore, scanInFlight, advanceFigmaScopeRevision, classifyLiveObservedFile,
  signatureTools } = globalThis.__figmaReliability;
delete globalThis.__figmaReliability;
const { FigmaParser, configureFigmaStreamReaderLauncher } = require('../parsers/figma');
const { startFigmaStreamWorkerProcess } = require('../parsers/figma-stream-worker');
const { MessageChannel } = require('node:worker_threads');

// Keep the worker protocol, tokenizer, byte credits and asynchronous messages.
// Avoid hundreds of process launches in CI. This does not time native startup.
function launchReader() {
  const { port1, port2 } = new MessageChannel();
  startFigmaStreamWorkerProcess({
    on(event, fn) { port2.on(event, data => fn({ data })); },
    postMessage(message) { port2.postMessage(message); },
  });
  return {
    onMessage(fn) { port1.on('message', fn); },
    onExit(fn) { port1.once('close', fn); },
    postMessage(message) { port1.postMessage(message); },
    kill() { port1.close(); port2.close(); },
  };
}

const { callIpc, callIpcRaw, waitFor, readStoredProjectIndependently: stored } = h;
const rounds = 10;
const key = 'DesignSuite22';
const full = 'entire-file';
const page = 'current-page';
const link = (n, param = 'node-id') => `https://www.figma.com/design/${key}/Campaign?${param}=1-${n}`;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const cache = id => path.join(h.TEST_HOME, '.crate', 'figma-assets', id);
const manual = id => callIpc('figma:scan-project', id);
const preScan = id => callIpc('projects:pre-package-scan', id);
const idle = id => waitFor(() => !busy(id), 'Figma work did not settle', 15000);
const sorted = values => [...values].sort();
const now = Date.now;
let elapsed = 0;
test.before(() => {
  configureFigmaStreamReaderLauncher(launchReader);
  assert.equal(h.sfi().backend(), h.SFI_BACKEND);
  // Advance for server cooldowns and Package deadlines. Timers, IPC and performance.now stay real.
  Date.now = () => now() + elapsed;
});
test.afterEach(async () => h.resetSfiState());
test.after(() => {
  configureFigmaStreamReaderLauncher(null);
  Date.now = now;
  h.cleanupHarness();
});

// Valid grayscale PNGs. The larger sibling images have distinct, incompressible
// scanlines so that a stray sibling download is visible in both bytes and cost.
function png(label, side) {
  function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type), data]);
    const result = Buffer.alloc(body.length + 8);
    result.writeUInt32BE(data.length);
    body.copy(result, 4);
    result.writeUInt32BE(crc32(body), result.length - 4);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  const pixels = crypto.createHash('shake256', { outputLength: side * (side + 1) }).update(label).digest();
  for (let i = 0; i < pixels.length; i += side + 1) pixels[i] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function fixture(large = false) {
  const assets = new Map();
  const pages = [];
  const requests = [];
  const unexpected = [];
  let version = 1, minutes = 1;
  const componentId = '9:1';
  const components = { [componentId]: { remote: false, name: 'Badge' } };
  function asset(name, side = 8) {
    const bytes = png(name, side);
    const ref = crypto.createHash('sha1').update(bytes).digest('hex');
    assets.set(ref, { name, bytes, hash: sha(bytes) });
    return ref;
  }
  const shared = asset('Shared logo');
  const badge = asset('Badge photo');
  const picture = (id, ref) => ({
    id, type: 'RECTANGLE', name: assets.get(ref).name,
    fills: [{ type: 'IMAGE', imageRef: ref, scaleMode: 'FILL' }],
  });
  function add(n, name, side) {
    const { images, refs } = pages[n - 1];
    const ref = asset(name, side);
    images.push(picture(`${n + 10}:${100 + assets.size}`, ref));
    refs.push(ref);
    return ref;
  }
  for (let n = 1; n <= 5; n++) {
    const images = [];
    const children = [
      { type: 'TEXT', id: `${n + 10}:1`, name: 'Title', characters: 'Campaign', style: { fontFamily: `FixtureFont${n}`, fontWeight: 600 } },
      picture(`${n + 10}:2`, shared),
      { type: 'FRAME', id: `${n + 10}:3`, name: 'Gallery', children: images },
      n === 5 ? { type: 'COMPONENT', id: componentId, name: 'Badge', children: [picture('9:2', badge)] }
        : { type: 'INSTANCE', id: `${n + 10}:4`, name: 'Badge', componentId },
    ];
    pages.push({ canvas: { id: `1:${n}`, type: 'CANVAS', name: `Page ${n}`, children }, images, refs: [] });
    const count = n === 1 ? 4 : large ? 125 : 2;
    for (let i = 0; i < count; i++) add(n, `Photo ${n} - ${i}`, large && n !== 1 && i === 0 ? 512 : 8);
  }
  function expected(n) {
    const active = (n ? [pages[n - 1]] : pages).filter(p => !p.empty && !p.deleted);
    return active.length ? [shared, badge, ...active.flatMap(p => p.refs)] : [];
  }
  function remove(n) {
    pages[n - 1].images.pop();
    advance();
    return pages[n - 1].refs.pop();
  }
  function clear(n) {
    for (const p of n ? [pages[n - 1]] : pages) {
      p.canvas.children.splice(1); // keep the page and its TEXT node
      p.empty = true;
    }
    advance();
  }
  function edit(consolidate = false) {
    const { images, refs } = pages[0];
    const replacement = asset('Replacement');
    images[0] = picture(images[0].id, replacement);
    refs[0] = replacement;
    images.splice(1, 1);
    refs.splice(1, 1);
    const added = add(1, 'Addition');
    if (consolidate) {
      // Replace hundreds of draft photos with repeated placements of four
      // approved shots per sibling. All five pages and 500+ nodes remain.
      for (const sibling of pages.slice(1)) {
        sibling.refs.length = 4;
        for (let i = 4; i < sibling.images.length; i++) {
          sibling.images[i].fills[0].imageRef = sibling.refs[i % 4];
        }
      }
    }
    advance();
    return [replacement, added];
  }
  function advance() {
    version++;
    minutes++;
  }
  // The file in one state. `api.serve` answers each kind of request from its own.
  const snapshot = () => ({ version, minutes, images: [...pages[0].images], refs: [...pages[0].refs] });
  function show(state) {
    ({ version, minutes } = state);
    for (const list of ['images', 'refs']) pages[0][list].splice(0, Infinity, ...state[list]);
  }
  const countNodes = node => 1 + (node.children || []).reduce((total, child) => total + countNodes(child), 0);

  // Capture the response at dispatch, before any gate. A delayed older read
  // must receive its own version even if the test edits the document meanwhile.
  async function fetch(rawUrl, options) {
    const url = new URL(rawUrl);
    const base = `/v1/files/${key}`;
    const ids = url.searchParams.get('ids');
    const asks = url.pathname === base + '/meta' ? 'meta' : url.searchParams.get('depth') === '1' ? 'depth' : 'document';
    if (api.serve) show(api.serve[asks] || api.serve.document);
    const canvases = pages.filter(p => !p.deleted).map(p => p.canvas);
    const modified = new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
    const doc = { name: 'Campaign', version: String(version), lastModified: modified, components };
    const request = { kind: '', ids, version, nodes: 0 };
    let payload;
    if (url.hostname === 'cdn.figma.test') {
      request.kind = 'cdn';
      request.ref = url.pathname.slice(1, -4);
      payload = assets.get(request.ref)?.bytes;
    } else if (url.hostname === 'api.figma.com') {
      if (url.pathname === base + '/meta') {
        request.kind = 'meta';
        payload = { file: api.rawMeta ?? (api.timestampOnly ? { name: doc.name, last_touched_at: '2026-01-01T00:00:00Z' }
          : { name: doc.name, version: doc.version, last_touched_at: modified }) };
      } else if (url.pathname === base && !url.searchParams.has('geometry')) {
        const depth = url.searchParams.get('depth');
        request.kind = depth === '1' ? 'depth' : ids ? 'page' : 'full';
        if (api.timestampOnly && depth === '1') {
          delete doc.version;
          doc.lastModified = '2026-01-01T00:00:00Z';
        }
        if (api.documentVersion !== undefined) doc.version = api.documentVersion;
        const children = depth === '1' ? canvases.map(({ id, name, type }) => ({ id, name, type }))
          : ids ? canvases.filter(p => p.id === ids) : canvases;
        payload = { ...doc, document: { id: '0:0', type: 'DOCUMENT', name: 'Document', children } };
        request.nodes = countNodes(payload.document);
      } else if (url.pathname === base + '/nodes' && ids === componentId) {
        request.kind = 'nodes';
        const document = pages[4].canvas.children[3];
        payload = { ...doc, version: api.componentVersion ?? doc.version, nodes: { [componentId]: { document, components } } };
        request.nodes = countNodes(document);
      } else if (url.pathname === base + '/images') {
        request.kind = 'images';
        // Figma returns the file-wide map even for a page read.
        payload = { meta: { images: Object.fromEntries(api.expected().filter(ref => ref !== api.omitted).map(ref =>
          [ref, `https://cdn.figma.test/${ref}.png`])) } };
      } else if (url.pathname === `/v1/images/${key}` && ids && api.render) {
        request.kind = 'render';
        request.renderVersion = url.searchParams.get('version');
        payload = { images: api.render(ids.split(',')) };
      }
    }
    if (!payload) {
      unexpected.push(url.pathname);
      throw new Error('Unexpected synthetic Figma request');
    }
    requests.push(request);
    let bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    const status = await api.intercept?.(request, options) || 200;
    if (status !== 200) bytes = Buffer.from('{}');
    request.bytes = bytes.length;
    return {
      ok: status === 200, status,
      headers: { get: name => status === 429 && name.toLowerCase() === 'retry-after' ? '30' : null },
      body: Readable.from([bytes]), buffer: async () => bytes,
    };
  }
  const api = { pages, assets, requests, unexpected, expected, fetch, add, edit, remove, clear,
    advance, snapshot, show,
    rewind() { version--; minutes++; } }; // restored, so its edit time goes on
  return api;
}

function exportFixture() {
  const api = fixture();
  api.clear(); // Begin with five text-only canvases.
  const { canvas, images, refs } = api.pages[0];
  images.length = refs.length = 0;
  api.expected = () => refs; // Only image fills go in the file-wide image map.
  api.render = ids => Object.fromEntries(images.filter(node => node.exportSettings && ids.includes(node.id))
    .map(node => [node.id, `https://cdn.figma.test/${node.id}.png`]));
  canvas.children.push({ type: 'FRAME', id: '11:3', name: 'Brand', children: images });
  for (const [id, name] of [['41:1', 'Logo'], ['41:2', 'Icon']]) {
    const bytes = png(name, 8);
    api.assets.set(id, { name, bytes, hash: sha(bytes) });
    images.push({ id, name, type: 'VECTOR', exportSettings: [{ format: 'PNG' }] });
  }
  return api;
}

function addExport(api, node, name = node.name) {
  node.exportSettings = [{ format: 'PNG' }];
  const bytes = png(name, 8);
  api.assets.set(node.id, { name, bytes, hash: sha(bytes) });
  return node.id;
}

for (const n of [1, 0]) {
  const scope = n ? page : full;
  for (const history of ['together', 'logo-first', 'photos-first', 'watcher', 'package']) {
    test(`Completeness mixed ${scope} ${history} includes every marked export and one copy per photo`, async () => {
      const api = exportFixture();
      const nodes = api.pages[0].images;
      const later = history === 'together' ? [] : nodes.splice(history === 'logo-first' ? 1 : 0);
      let photo = history === 'logo-first' ? null : api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      if (later.length) {
        await hydrate(id);
        nodes.unshift(...later);
        photo ||= api.add(1, 'Photo');
        api.advance();
        if (history === 'watcher') {
          scheduler.resetBudget();
          scheduler.fire();
          await waitFor(() => !scheduler.entry(id).running, 'poll did not settle');
        } else if (history !== 'package') {
          assert.ok((await manual(id)).success);
        }
        await idle(id);
      }
      const expected = [photo, '41:1', '41:2'];
      if (!['watcher', 'package'].includes(history)) {
        exact(stored(id).files.map(f => f.figmaAssetIdentity), expected, 'scan inventory');
      }
      await hydrate(id);
      await idle(id);
      inventory(id, api, expected, { n });
      assert.equal(await status(id), 'ready');
      await checkPackage(id, api, expected);
      checkScope(id, n, api);
    });
  }

  test(`Completeness ${scope} marks a parent frame independently and keeps component originals scoped`, async () => {
    const api = fixture();
    const parent = api.pages[0].canvas.children[2];
    parent.name = 'Poster';
    const component = api.pages[4].canvas.children[3];
    const poster = addExport(api, parent);
    const badge = addExport(api, component);
    parent.children.push({ ...parent.children[0], id: '10:8' });
    api.render = ids => Object.fromEntries(ids.map(node => [node, `https://cdn.figma.test/${node}.png`]));
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const wanted = [poster, ...(n ? [] : [badge])];
    exact(api.requests.filter(r => r.kind === 'render').flatMap(r => r.ids.split(',')), wanted, 'only explicit in-scope exports');
    await checkPackage(id, api, [...api.expected(n), ...wanted]);
  });
}

async function legacyPhotoInventory(n) {
  const api = exportFixture();
  const photo = api.add(1, 'Photo');
  const id = await create(api, n);
  const state = stateStore();
  const [row] = state.listFigmaScanState(id);
  // Simulate the exact pre-upgrade state. Only the placed image was
  // discovered, and the inventory was recorded as complete.
  delete row.exportsInventoried;
  row.manifest.items = [['r', photo]];
  state.putFigmaScanState(row);
  h.sfi().mutate(id, project => {
    delete project.figmaExportBaselineEstablished;
    project.files = project.files.filter(file => file.figmaImageRef);
  });
  forgetSummaries(id);
  forgetFacts();
  return { api, photo, id, state };
}

for (const n of [1, 0]) {
  const scope = n ? page : full;
  for (const via of ['scan', 'package', 'restart']) {
    test(`Completeness ${scope} rechecks a legacy photo inventory and honors Exclude existing assets via ${via}`, async () => {
      const { api, photo, id, state } = await legacyPhotoInventory(n);
      if (via === 'restart') state.deleteFigmaScanStateForProject(id);
      assert.ok((await callIpc('projects:set-existing-assets-decision', id, 'skip')).success);
      const start = api.requests.length;
      if (via === 'scan') {
        assert.ok((await manual(id)).success);
        await idle(id);
      }
      await hydrate(id);
      assert.ok(api.requests.slice(start).some(r => r.kind === (n ? 'page' : 'full')));
      const upgraded = stored(id);
      assert.equal(upgraded.files.length, 3);
      assert.ok(upgraded.files.every(file => file.assetOrigin === 'existing' && upgraded.excludedAssetKeys.includes(file.fileId)));
      assert.ok(!api.requests.slice(start).some(r => ['render', 'cdn'].includes(r.kind)));
      assert.ok(state.listFigmaScanState(id)[0].exportsInventoried);
      // A later addition, even after a restart of the memory store, is Added.
      if (via === 'restart') state.deleteFigmaScanStateForProject(id);
      assert.equal(api.remove(1), photo);
      const next = { id: '41:3', name: 'New', type: 'VECTOR' };
      api.pages[0].images.push(next);
      const added = addExport(api, next);
      await hydrate(id);
      await checkPackage(id, api, [added]);
      exact(downloads(api.requests.slice(start)), [added], 'old exports stayed excluded');
    });
  }

  for (const first of ['scan', 'package']) {
    test(`Completeness ${scope} upgrade retry after failed ${first} keeps later exports Added`, async () => {
      const { api, photo, id, state } = await legacyPhotoInventory(n);
      assert.ok((await callIpc('projects:set-existing-assets-decision', id, 'skip')).success);
      const start = api.requests.length;
      // The document succeeds, but its image map does not. Even a second
      // failed attempt using that summary must not finish the upgrade.
      if (first === 'scan') {
        api.omitted = photo;
        await manual(id);
      } else {
        api.intercept = r => r.kind === 'images' ? 500 : 200;
        assert.ok((await preScan(id)).error);
      }
      await idle(id);
      assert.ok(api.requests.slice(start).some(r => r.kind === (n ? 'page' : 'full')));
      const retryAt = api.requests.length;
      assert.ok((await preScan(id)).error);
      await idle(id);
      assert.ok(!stored(id).figmaExportBaselineEstablished);
      const failedRecord = state.listFigmaScanState(id);
      assert.equal(failedRecord[0].assetsComplete, false);

      api.omitted = null;
      api.intercept = null;
      await hydrate(id);
      await idle(id);
      assert.deepEqual(api.requests.slice(retryAt).map(r => r.kind), ['meta', 'images', 'meta', 'images']);
      assert.deepEqual(state.listFigmaScanState(id), failedRecord, 'reuse never records a document read');
      const upgraded = stored(id);
      exact(upgraded.files.map(f => f.figmaAssetIdentity), [photo, '41:1', '41:2'], 'upgraded inventory');
      assert.ok(upgraded.files.every(f => f.assetOrigin === 'existing' && upgraded.excludedAssetKeys.includes(f.fileId)));

      // Exercise both the next direct Package and a Scan Now after loss
      // of in-memory evidence, as on restart of the fallback store.
      const next = { id: '41:3', name: 'New', type: 'VECTOR' };
      api.pages[0].images.push(next);
      const added = addExport(api, next);
      api.advance();
      if (first === 'package') {
        forgetSummaries(id);
        state.deleteFigmaScanStateForProject(id);
        assert.ok((await manual(id)).success);
        await idle(id);
      }
      await hydrate(id);
      const current = stored(id);
      const row = current.files.find(f => f.figmaNodeId === added);
      assert.equal(row?.assetOrigin, 'added');
      assert.ok(!current.excludedAssetKeys.includes(row.fileId));
      assert.equal(upgraded.figmaExportBaselineEstablished, true);
      await checkPackage(id, api, [added]);
      exact(downloads(api.requests.slice(start)), [added], 'only the new export was downloaded');
    });
  }

  test(`Completeness ${scope} upgrade retry with a complete manifest and no new document read`, async () => {
    const api = exportFixture();
    api.add(1, 'Photo');
    const id = await create(api, n);
    assert.ok((await callIpc('projects:set-existing-assets-decision', id, 'skip')).success);
    // The file's combined inventory was saved before the project upgrade finished.
    h.sfi().mutate(id, project => { delete project.figmaExportBaselineEstablished; });
    const before = api.requests.length;
    await hydrate(id);
    assert.deepEqual(api.requests.slice(before).map(r => r.kind), ['meta']);
    const node = { id: '41:3', name: 'New', type: 'VECTOR' };
    api.pages[0].images.push(node);
    const added = addExport(api, node);
    api.advance();
    await hydrate(id);
    await checkPackage(id, api, [added]);
    exact(downloads(api.requests.slice(before)), [added], 'old exports stayed excluded');
  });

  test(`Completeness ${scope} removing the last photo cannot turn old excluded exports into additions`, async () => {
    const api = exportFixture();
    api.add(1, 'Photo');
    const id = await create(api, n);
    assert.ok((await callIpc('projects:set-existing-assets-decision', id, 'skip')).success);
    api.remove(1);
    assert.ok((await manual(id)).success);
    await idle(id);
    await hydrate(id);
    const project = stored(id);
    assert.equal(project.files.length, 2);
    assert.ok(project.files.every(file => file.assetOrigin === 'existing' && project.excludedAssetKeys.includes(file.fileId)));
    assert.deepEqual(downloads(api.requests), []);
    assert.ok(!api.requests.some(r => r.kind === 'render'));
  });

  test(`Completeness ${scope} removing an export setting keeps only the original placement`, async () => {
    const api = exportFixture();
    const nodes = api.pages[0].images;
    nodes.pop();
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const start = api.requests.length;
    const photo = api.add(1, 'Photo');
    const previous = nodes.shift();
    nodes[0].id = previous.id;
    api.advance();
    await hydrate(id);
    await idle(id);
    inventory(id, api, [photo], { n });
    assert.ok(!api.requests.slice(start).some(r => r.kind === 'render'));
    await checkPackage(id, api, [photo]);
  });
}

test('Completeness a transformed photo marked for export includes distinct original and rendered bytes', async () => {
  const api = exportFixture();
  const nodes = api.pages[0].images;
  nodes.length = 0;
  const photo = api.add(1, 'Photograph');
  nodes[0].opacity = 0.5;
  const transformed = addExport(api, nodes[0], 'Transformed photo');
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'dual-'));
  try {
    const { names, folder } = await reviewNames(id, output);
    assert.equal(names.length, 2);
    const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter(e => e.isFile() && e.name !== 'crate-provenance.json');
    exact(files.map(e => sha(fs.readFileSync(path.join(e.parentPath, e.name)))),
      [photo, transformed].map(ref => api.assets.get(ref).hash), 'original and rendered photo');
    assert.equal(new Set(files.map(e => e.name)).size, 2);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test('Completeness a photo and 100 exports have no eager renders and one included-only batch', async () => {
  const api = exportFixture();
  const nodes = api.pages[0].images;
  nodes.length = 0;
  const expected = [api.add(1, 'Photo')];
  for (let i = 0; i < 100; i++) {
    const node = { id: '75:' + i, type: 'VECTOR', name: 'Logo ' + i };
    nodes.push(node);
    expected.push(addExport(api, node));
  }
  const id = await create(api, 1);
  inventory(id, api, expected, { deferred: true, n: 1 });
  assert.ok(!api.requests.some(r => ['render', 'cdn'].includes(r.kind)));
  await include(id);
  const excluded = expected.pop();
  await callIpc('projects:remove-file', id, stored(id).files.find(f => f.figmaNodeId === excluded).fileId);
  await hydrate(id);
  const requests = api.requests.filter(r => r.kind === 'render');
  assert.equal(requests.length, 1);
  exact(requests[0].ids.split(','), expected.slice(1), 'render batch');
  exact(downloads(api.requests), expected, 'included downloads');
  const start = api.requests.length;
  await hydrate(id);
  assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
  await checkPackage(id, api, expected);
});

for (const damage of ['extra', 'missing', 'rate-limited']) {
  test(`Completeness a ${damage} deferred render result cannot authorize a partial package`, async () => {
    const api = exportFixture();
    const photo = api.add(1, 'Photo');
    const id = await create(api, 1);
    await include(id);
    const render = api.render;
    api.render = ids => {
      const images = render(ids);
      if (damage === 'missing') delete images['41:1'];
      if (damage === 'extra') images['91:8'] = 'https://cdn.figma.test/91:8.png';
      return images;
    };
    if (damage === 'rate-limited') api.intercept = r => r.kind === 'render' ? 429 : 200;
    const failure = await preScan(id);
    if (damage === 'rate-limited') elapsed += 31000;
    assert.ok(failure.error);
    await idle(id);
    assert.notEqual(await status(id), 'ready');
    assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
    assert.ok(!downloads(api.requests).includes('91:8'));
    api.intercept = null;
    api.render = render;
    await hydrate(id);
    await checkPackage(id, api, ['41:1', '41:2', photo]);
    assert.equal(await status(id), 'ready');
  });
}

// After the renderer's 12 s race, Review can arrive during the same click's
// pre-scan. Hold the document response and advance the clock for deadlines.
// Timestamp-only metadata forces a fresh read on every click.
for (const scenario of ['photo', 'pause', 'exports', 'read timeout', 'read failure', 'render timeout', 'render failure']) {
  test(`P0 slow Figma pre-scan hands off to Review: ${scenario}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    const photosOnly = scenario === 'photo' || scenario === 'pause';
    if (photosOnly) api.pages[0].images.length = 0;
    api.timestampOnly = scenario !== 'read timeout';
    const photo = api.add(1, 'Photo');
    const refs = photosOnly ? [photo] : [photo, '41:1', '41:2'];
    const id = await create(api, 1);
    await include(id);
    await hydrate(id);
    await idle(id);
    api.advance();
    const holdRead = gate(), holdRender = gate();
    let reading = false, rendering = false;
    api.intercept = async request => {
      if (request.kind === 'page') {
        reading = true;
        await holdRead.promise;
        if (scenario === 'read failure') return 500;
      }
      if (request.kind === 'render') {
        rendering = true;
        await holdRender.promise;
        if (scenario === 'render failure') return 500;
      }
      return 200;
    };
    const scan = preScan(id);
    let review;
    try {
      await waitFor(() => reading, 'document read never started');
      elapsed += 12000;
      const pending = callIpcRaw('projects:prepare-package-review', id).then(result => (review = result));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(review, undefined, 'Review returned before the read settled');
      if (scenario === 'pause') {
        await callIpcRaw('projects:pause', id);
        holdRead.release();
        await pending;
        assert.equal(stored(id).status, 'paused');
        assert.equal(review.token, undefined);
        assert.equal(review.error, 'package_review_changed');
        return;
      }
      if (scenario !== 'read timeout') holdRead.release();
      if (!photosOnly && !scenario.startsWith('read')) {
        await waitFor(() => rendering, 'render never started');
        // Cross one scan-wait poll with the render still pending.
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(review, undefined, 'Review must wait for the pending render');
      }
      if (scenario.endsWith('timeout')) elapsed += 31000;
      else holdRender.release();
      await pending;
      if (scenario.endsWith('timeout')) {
        assert.equal(review.token, undefined);
        assert.equal(review.error, 'figma_still_reading');
        assert.equal(review.diagnostics.figmaReadMegabytes, 0);
      } else if (scenario.endsWith('failure')) {
        assert.equal(review.token, undefined);
        assert.match(review.error, /could not securely retrieve all Figma assets/i);
      } else {
        assert.ok(review.token, review.error);
        exact(review.files.map(file => file.name), names(api, refs), 'same-click review');
      }
    } finally {
      holdRead.release();
      holdRender.release();
      await scan;
      await idle(id);
      api.intercept = null;
      if (review?.token) await callIpcRaw('projects:package-review-closed', id, review.token);
    }
    if (scenario.endsWith('failure')) await hydrate(id);
    await checkPackage(id, api, refs);
  });
}

// A timestamp-only read belongs to this click. A retry would read the whole
// document again, even if the user just reviewed exactly the same artwork.
for (const scenario of ['review', 'mixed', 'photo', 'whole', 'changed', 'failed', 'paused', 'deadline', 'versioned',
  'render failure', 'render timeout']) {
  test(`P0 slow Figma document during Package: ${scenario}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    api.timestampOnly = scenario !== 'versioned';
    if (scenario === 'photo') api.pages[0].images.length = 0;
    const photo = api.add(1, 'Photo');
    const refs = scenario === 'photo' ? [photo] : [photo, '41:1', '41:2'];
    const id = await create(api, scenario === 'whole' ? 0 : 1);
    await include(id);
    await hydrate(id);
    await idle(id);
    const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'slow-confirm-'));
    t.after(() => fs.rmSync(output, { recursive: true, force: true }));
    const review = () => callIpcRaw('projects:prepare-package-review', id);
    const old = scenario === 'review' ? null : await review();
    if (old) assert.ok(old.token, old.error);
    if (scenario === 'changed') {
      const bytes = png('New logo', 8);
      api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
    }
    const needsRender = ['changed', 'review', 'render failure', 'render timeout'].includes(scenario);
    if (needsRender || scenario === 'versioned') api.advance();
    const start = api.requests.length;
    const read = gate(), render = gate();
    let reading = false, rendering = false, result;
    api.intercept = async request => {
      if (request.kind === 'page' || request.kind === 'full') {
        reading = true;
        await read.promise;
        if (scenario === 'failed') return 500;
      }
      if (request.kind === 'render') {
        rendering = true;
        await render.promise;
        if (scenario === 'render failure') return 500;
      }
      return 200;
    };
    const scan = preScan(id);
    const confirm = () => callIpcRaw('projects:package', id, output, old.token);
    let pending;
    try {
      await waitFor(() => reading, 'fresh read did not start');
      elapsed += 12000; // renderer starts Review or confirms its existing token
      pending = (old ? confirm() : review()).then(value => { result = value; });
      await new Promise(resolve => setImmediate(resolve));
      elapsed += scenario === 'deadline' ? 109000 : 33000;
      // Cross a wait poll with the document still reading, beyond 12 + 30 s.
      await new Promise(resolve => setTimeout(resolve, 300));
      if (scenario === 'versioned' || scenario === 'deadline') {
        await waitFor(() => !!result, 'wait exceeded its deadline');
        assert.equal(result.error, 'figma_still_reading');
      } else {
        assert.equal(result, undefined, 'returned before the private read settled');
        if (scenario === 'paused') await callIpcRaw('projects:pause', id);
        read.release();
        if (needsRender) {
          await waitFor(() => rendering, 'new artwork was not requested');
          await new Promise(resolve => setTimeout(resolve, 300));
          assert.equal(result, undefined, 'returned before the render settled');
        }
        if (scenario === 'render timeout') {
          elapsed += 31000;
          await waitFor(() => !!result, 'render wait exceeded its deadline');
          assert.equal(result.error, 'figma_still_reading');
        } else render.release();
        await pending;
      }
    } finally {
      read.release();
      render.release();
      await scan;
      await pending;
      await idle(id);
      api.intercept = null;
    }
    assert.equal(api.requests.slice(start).filter(r => ['page', 'full'].includes(r.kind)).length, 1);
    if (scenario === 'review') {
      assert.ok(result.token, result.error);
      exact(result.files.map(f => f.name), names(api, refs), 'slow Review');
      await callIpcRaw('projects:package-review-closed', id, result.token);
    } else if (scenario === 'changed') {
      assert.equal(result.error, 'package_review_changed');
      assert.ok(result.review?.token);
      await callIpcRaw('projects:package-review-closed', id, result.review.token);
    } else if (scenario === 'failed' || scenario === 'render failure') {
      assert.match(result.error, /could not securely retrieve all Figma assets/i);
    } else if (scenario === 'paused') {
      assert.equal(result.error, 'stale_activation');
    } else if (!['deadline', 'versioned', 'render timeout'].includes(scenario)) {
      assert.equal(result.success, true, result.error);
      assert.equal(fs.readdirSync(output).length, 1);
      checkPackageFiles(result.folderPath, api, refs);
    }
    if (!result.success) assert.deepEqual(fs.readdirSync(output), []);
    if (old) assert.equal((await confirm()).error, 'package_review_replayed');
    if (scenario === 'render failure') await hydrate(id);
    if (needsRender) await checkPackage(id, api, refs);
  });
}

test('P0 pending renders preserve the Existing Assets choice before Package', async () => {
  const api = exportFixture();
  const photo = api.add(1, 'Photo');
  const id = await create(api, 1);
  assert.equal(stored(id).assetBaseline.status, 'decision-required');
  await hydrate(id);
  const review = await callIpcRaw('projects:prepare-package-review', id);
  assert.equal(review.error, 'asset_baseline_decision_required');
  assert.equal(review.token, undefined);
  assert.ok(!api.requests.some(r => r.kind === 'render'));
  await include(id);
  await hydrate(id);
  await checkPackage(id, api, [photo, '41:1', '41:2']);
});

// Confirmation does its own pre-scan. An obsolete status can invalidate
// the reviewed selection here even if the opening click succeeded.
async function confirmAfterPoll(t, id, api, expected) {
  const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'render-overlap-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const review = await callIpcRaw('projects:prepare-package-review', id, output);
  assert.ok(review.token, review.error);
  exact(review.files.map(file => file.name), names(api, expected), 'review inventory');
  await hydrate(id);
  const packaged = await callIpcRaw('projects:package', id, output, review.token);
  assert.equal(packaged.success, true, packaged.error);
  checkPackageFiles(packaged.folderPath, api, expected);
}

// The saved row and the poll's own metadata have separate lifetimes. Exercise
// a poll decided before Package writes a new row, and one started afterwards
// when a successful summary retry intentionally left the failed row in place.
for (const n of [1, 0]) {
  test(`P0 incomplete scan during Package: ${n ? page : full} fresh download failure`, async t => {
    const api = fixture();
    const id = await baseline(api, n);
    const added = api.add(1, 'New photo');
    api.advance();
    api.intercept = request => request.kind === 'cdn' && request.ref === added ? 500 : 200;
    assert.match((await preScan(id)).error, /could not securely retrieve/i);
    await idle(id);
    // The download failed before a new scan record could be saved.
    assert.equal(stored(id).files.some(row => row.figmaAssetIdentity === added), false);
    api.intercept = null;
    await poll(id, api, 'incomplete');
    assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
    await hydrate(id);
    await confirmAfterPoll(t, id, api, api.expected(n));
  });

  for (const { scenario, retry, limited, photoOnly, rateLimited, manualFirst, edit } of [
    { scenario: 'image retry', retry: true },
    { scenario: 'image retry 429', retry: true, rateLimited: true },
    { scenario: 'image retry 429 limited seat', retry: true, rateLimited: true, limited: true },
    { scenario: 'image retry 429 after Scan Now', retry: true, rateLimited: true, manualFirst: true },
    { scenario: 'image retry 429 with edit', retry: true, rateLimited: true, edit: true },
    { scenario: 'upgrade' },
    { scenario: 'limited seat', limited: true },
    { scenario: 'limited seat photo only', limited: true, photoOnly: true },
  ]) {
    test(`P0 incomplete scan during Package: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const { api, photo, id, state } = await legacyPhotoInventory(n);
      await include(id);
      await idle(id);
      if (scenario !== 'upgrade') {
        const failure = rateLimited ? 429 : 500;
        api.intercept = request => request.kind === 'images' ? failure : 200;
        if (manualFirst) assert.equal((await manual(id)).rateLimited, true);
        else assert.ok((await preScan(id)).error);
        await idle(id);
        const [row] = state.listFigmaScanState(id);
        assert.equal(row.assetFetchStatus, 'failed');
        if (rateLimited) {
          assert.equal(row.assetFetchFailureReason, 'rate-limited');
          const requests = api.requests.length;
          assert.ok((await preScan(id)).error);
          // Scan Now can leave an included photo with an existing CDN
          // URL. No API request or export download is allowed in the wait.
          const duringWait = api.requests.slice(requests);
          if (manualFirst && !n) {
            assert.deepEqual(duringWait.map(r => [r.kind, r.ref]), [['cdn', photo]]);
          } else {
            assert.deepEqual(duringWait, []);
          }
          elapsed += 31000;
        }
      }
      if (limited) {
        projectStore().set('figmaRequestState', { rateLimitType: 'low' });
        if (retry) {
          // Until recovery the saved failure is still current.
          await poll(id, api, 'waiting');
          assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        } else {
          if (photoOnly) api.pages[0].images.splice(0, 2);
          api.advance();
        }
      }
      const before = state.listFigmaScanState(id);
      const start = api.requests.length;
      const meta = gate(), images = gate(), logo = gate();
      let checking = false, mapping = false, downloading = false;
      api.intercept = async request => {
        if (request.kind === 'meta' && !checking && !retry) {
          checking = true;
          await meta.promise;
        }
        if (request.kind === 'images') {
          mapping = true;
          if (!retry) await images.promise;
        }
        if (request.kind === 'cdn' && request.ref === '41:1') {
          downloading = true;
          await logo.promise;
        }
        return 200;
      };
      const tick = () => {
        scheduler.resetBudget();
        scheduler.fire();
        assert.equal(scheduler.entry(id).running, true);
      };
      let attempt;
      try {
        if (!retry) {
          tick();
          await waitFor(() => checking, 'no background metadata request');
        }
        attempt = preScan(id);
        if (!retry) {
          await waitFor(() => mapping, 'no Package image map');
          meta.release();
          await waitFor(() => pendingScan(id), 'poll did not wait for Package');
          const [entry] = pendingScan(id);
          assert.equal(entry.readDecision, limited ? 'low-seat' : 'background-version-only');
          assert.equal(entry.assetFetchStatus, limited ? 'failed' : 'not-attempted');
          images.release();
        } else {
          await waitFor(() => downloading, 'no Package render after retry');
          assert.deepEqual(state.listFigmaScanState(id), before, 'summary reuse leaves the scan record unchanged');
          if (edit) {
            const bytes = png('Updated logo', 8);
            api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
            api.advance();
          }
          tick();
        }
        await waitFor(() => !scheduler.entry(id).running && !pendingScan(id), 'poll did not commit');
      } finally {
        meta.release();
        images.release();
        logo.release();
        api.intercept = null;
      }
      const result = await attempt;
      await idle(id);
      assert.equal(result.figmaImport, undefined);
      const requests = api.requests.slice(start);
      assert.equal(requests.filter(r => r.kind === 'meta').length, 2);
      assert.equal(requests.filter(r => r.kind === 'page' || r.kind === 'full').length, retry ? 0 : 1);
      assert.equal(requests.filter(r => r.kind === 'images').length, 1);
      if (edit) {
        assert.match(result.error, /could not securely retrieve/i);
        assert.equal(stored(id).figmaSession.trackedFiles[0].failureCategory, 'figma-changed');
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        await hydrate(id);
      } else {
        assert.equal(result.error, undefined);
        if (retry) await poll(id, api); // The old failure is still stored at the next tick.
      }
      await confirmAfterPoll(t, id, api, photoOnly ? [photo] : [photo, '41:1', '41:2']);
      checkScope(id, n, api);
    });
  }
}

// A failed photo download throws before the scan is saved. The retry reuses
// the document it already has and saves no scan either, so the stored row
// still names the older version while Package finishes the newer one.
for (const n of [1, 0]) {
  for (const { scenario, early, limited, photoOnly, change, reply } of [
    { scenario: 'checks during and after' },
    { scenario: 'check started before the retry', early: true },
    { scenario: 'limited seat', limited: true },
    { scenario: 'limited seat check started before the retry', limited: true, early: true },
    { scenario: 'photo only', photoOnly: true },
    { scenario: 'photo only check started before the retry', photoOnly: true, early: true },
    { scenario: 'photo only limited seat', photoOnly: true, limited: true },
    { scenario: 'photo only limited seat check started before the retry', photoOnly: true, limited: true, early: true },
    { scenario: 'edit', change: 'edit' },
    { scenario: 'edit on a limited seat', change: 'edit', limited: true },
    { scenario: 'older version again', change: 'rewind' },
    { scenario: 'rejected login', reply: 401 },
    { scenario: 'rate limit', reply: 429 },
  ]) {
    test(`P0 Package retry after a failed photo: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const saved = stateStore().listFigmaScanState(id);
      assert.equal(saved[0].assetsComplete, true);

      const added = api.add(1, 'New photo');
      const expected = [photo, added, ...(photoOnly ? [] : ['41:1', '41:2'])];
      api.advance();
      api.intercept = request => request.kind === 'cdn' && request.ref === added ? 500 : 200;
      // Two failures in a row must both leave the project blocked.
      for (let i = 0; i < 2; i++) {
        assert.match((await preScan(id)).error, /could not securely retrieve/i);
        await idle(id);
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        await poll(id, api, 'incomplete');
      }
      assert.deepEqual(stateStore().listFigmaScanState(id), saved, 'a failed photo saves no scan');
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });

      const meta = gate(), picture = gate(), logo = gate();
      let checking = false, fetching = false, rendering = false, answer = 200;
      api.intercept = async request => {
        if (request.kind === 'meta' && early && !checking) {
          checking = true;
          await meta.promise;
        }
        if (request.kind === 'cdn' && request.ref === added) {
          fetching = true;
          await picture.promise;
        }
        if (request.kind === 'cdn' && request.ref === '41:1') {
          rendering = true;
          await logo.promise;
        }
        return request.kind === 'meta' ? answer : 200;
      };
      const start = api.requests.length;
      const tick = () => {
        scheduler.resetBudget();
        scheduler.fire();
        assert.equal(scheduler.entry(id).running, true);
      };
      const landed = () => waitFor(() => !scheduler.entry(id)?.running && !pendingScan(id), 'check did not land');
      let attempt;
      try {
        if (early) {
          tick();
          await waitFor(() => checking, 'no background version check');
        }
        attempt = preScan(id);
        await waitFor(() => fetching, 'the retry never requested the photo');
        if (early) {
          meta.release();
          await waitFor(() => pendingScan(id), 'the check did not wait for Package');
        }
        picture.release();
        if (photoOnly) await attempt;
        else await waitFor(() => rendering, 'the retry never requested the logo');
        if (change === 'edit') {
          const bytes = png('Updated logo', 8);
          api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
          api.advance();
        } else if (change) api.rewind();
        if (reply) answer = reply;
        if (!early) tick();
        await landed();
        if (!early && !change && !reply) {
          tick(); // The same row is still stored at the next check.
          await landed();
        }
      } finally {
        meta.release();
        picture.release();
        logo.release();
      }
      const result = await attempt;
      await idle(id);
      const documents = api.requests.slice(start).filter(r => r.kind === 'page' || r.kind === 'full');
      assert.equal(documents.length, 0, 'the retry reuses the document');
      assert.deepEqual(stateStore().listFigmaScanState(id), saved, 'reuse never saves a document read');
      const blocked = async () => {
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        assert.notEqual(await status(id), 'ready');
      };
      if (reply === 401) {
        // The login ended, so the click stops. Only a reconnect recovers.
        assert.equal(result.figmaImport?.outcome, 'stopped');
        await blocked();
        return;
      }
      assert.equal(result.figmaImport, undefined);
      if (change) {
        assert.match(result.error, /could not securely retrieve/i);
        assert.equal(stored(id).figmaSession.trackedFiles[0].failureCategory, 'figma-changed');
        await blocked();
        api.intercept = null;
        await hydrate(id);
      } else if (reply === 429) {
        const before = api.requests.length;
        assert.ok((await preScan(id)).error);
        assert.equal(api.requests.length, before, 'nothing is sent during the wait');
        await blocked();
        elapsed += 31000;
        api.intercept = null;
        await hydrate(id);
      } else {
        assert.equal(result.error, undefined);
        assert.equal(await status(id), 'ready', 'the check that landed during the retry');
        api.intercept = null;
        await poll(id, api); // the next ordinary check
      }
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }
}

// Package's own version check can fail or name no version. The document it
// then reads does, but the saved row has nothing for a later check to match.
for (const n of [1, 0]) {
  for (const { scenario, early, limited, photoOnly, unversioned, change } of [
    { scenario: 'checks during and after' },
    { scenario: 'metadata names no version', unversioned: true },
    { scenario: 'check started before the click', early: true },
    { scenario: 'limited seat', limited: true },
    { scenario: 'limited seat check started before the click', limited: true, early: true },
    { scenario: 'photo only', photoOnly: true },
    { scenario: 'photo only limited seat', photoOnly: true, limited: true },
    { scenario: 'photo only limited seat check started before the click', photoOnly: true, limited: true, early: true },
    { scenario: 'edit', change: 'edit' },
    { scenario: 'edit on a limited seat', change: 'edit', limited: true },
    { scenario: 'older version again', change: 'rewind' },
  ]) {
    test(`P0 Package without a version check: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const added = api.add(1, 'New photo');
      const expected = [photo, added, ...(photoOnly ? [] : ['41:1', '41:2'])];
      api.advance();
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });

      const meta = gate(), picture = gate(), logo = gate();
      let checking = false, asked = false, fetching = false, rendering = false;
      api.intercept = async request => {
        if (request.kind === 'meta' && early && !checking) {
          checking = true;
          await meta.promise;
        } else if (request.kind === 'meta' && !asked) {
          asked = true;
          api.timestampOnly = false;
          return unversioned ? 200 : 500;
        }
        if (request.kind === 'cdn' && request.ref === added) {
          fetching = true;
          await picture.promise;
        }
        if (request.kind === 'cdn' && request.ref === '41:1') {
          rendering = true;
          await logo.promise;
        }
        return 200;
      };
      const tick = () => {
        scheduler.resetBudget();
        scheduler.fire();
        assert.equal(scheduler.entry(id).running, true);
      };
      const landed = () => waitFor(() => !scheduler.entry(id)?.running && !pendingScan(id), 'check did not land');
      let attempt;
      try {
        if (early) {
          tick();
          await waitFor(() => checking, 'no background version check');
        }
        api.timestampOnly = unversioned === true;
        attempt = preScan(id);
        await waitFor(() => fetching, 'Package never requested the photo');
        if (early) {
          meta.release();
          await waitFor(() => pendingScan(id), 'the check did not wait for Package');
        }
        picture.release();
        if (photoOnly) await attempt;
        else await waitFor(() => rendering, 'Package never requested the logo');
        const token = stateStore().listFigmaScanState(id)[0].changeToken;
        assert.equal(token?.version ?? null, null, 'the saved scan names no version');
        if (change === 'edit') {
          const bytes = png('Updated logo', 8);
          api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
          api.advance();
        } else if (change) {
          // The older version never had the new photo.
          api.rewind();
          api.pages[0].images.pop();
          expected.splice(1, 1);
        }
        if (!early) tick();
        await landed();
        if (!change) {
          tick();
          await landed();
        }
      } finally {
        meta.release();
        picture.release();
        logo.release();
      }
      const result = await attempt;
      await idle(id);
      if (change) {
        assert.match(result.error, /could not securely retrieve/i);
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        assert.equal(await status(id), 'waiting');
        api.intercept = null;
        if (change === 'rewind') api.show({ ...api.snapshot(), version: 9, minutes: 9 }); // only its next edit settles this
        await hydrate(id);
      } else {
        assert.equal(result.error, undefined);
        assert.equal(result.figmaImport, undefined);
        assert.equal(await status(id), 'ready');
        api.intercept = null;
      }
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  for (const answered of ['during the retry', 'after the retry']) {
    test(`P0 a check that saw the version before an edit posts no note: ${n ? page : full} answered ${answered}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      const meta = gate(), picture = gate();
      let checking = false, added, failing = true, fetching = false;
      api.intercept = async request => {
        if (request.kind === 'meta' && !checking) {
          checking = true;
          await meta.promise;
        }
        if (request.kind !== 'cdn' || request.ref !== added) return 200;
        if (failing) return 500;
        fetching = true;
        await picture.promise;
        return 200;
      };
      scheduler.resetBudget();
      scheduler.fire();
      await waitFor(() => checking, 'no background version check');
      try {
        added = api.add(1, 'New photo');
        api.advance();
        assert.ok((await preScan(id)).error);
        failing = false;
        const retry = preScan(id);
        await waitFor(() => fetching, 'the retry never requested the photo');
        if (answered === 'during the retry') {
          meta.release();
          await waitFor(() => pendingScan(id), 'the check did not wait for Package');
        }
        picture.release();
        assert.equal((await retry).error, undefined);
      } finally {
        meta.release();
        picture.release();
      }
      await waitFor(() => !scheduler.entry(id)?.running && !pendingScan(id), 'check did not land');
      await idle(id);
      assert.equal(stored(id).figmaSession.trackedFiles[0].warning ?? null, null);
      assert.equal(await status(id), 'ready');
      api.intercept = null;
      await poll(id, api);
      await confirmAfterPoll(t, id, api, [photo, added]);
    });
  }
}

// Start Watching makes one check whether or not Package is running. Hold it
// where it reads the stored login, so that it starts after Package has read
// the document and asks Figma for the version while the photos download. The
// saved row still names the older version then.
for (const n of [1, 0]) {
  for (const { scenario, change, retry, unfinished, unversioned, photoOnly, limited, scheduled, early } of [
    { scenario: 'older version again', change: 'rewind' },
    { scenario: 'older version again on a retry', change: 'rewind', retry: true },
    { scenario: 'older version again after an unfinished scan', change: 'rewind', unfinished: true },
    { scenario: 'older version again without a version check', change: 'rewind', unversioned: true },
    { scenario: 'older version again on a limited seat', change: 'rewind', limited: true },
    { scenario: 'older version again, photo only', change: 'rewind', photoOnly: true },
    { scenario: 'older version again, photo only limited seat', change: 'rewind', photoOnly: true, limited: true },
    { scenario: 'older version again, scheduled check', change: 'rewind', scheduled: true },
    { scenario: 'newer version', change: 'edit' },
    { scenario: 'no edit' },
    { scenario: 'no edit on a retry', retry: true },
    { scenario: 'no edit on a limited seat', limited: true },
    // These asked before the edit that Package then reads.
    { scenario: 'check started before the edit', early: true },
    { scenario: 'check started before the edit, photo only limited seat', early: true, photoOnly: true, limited: true },
  ]) {
    test(`P0 check while Package downloads photos: ${n ? page : full} ${scenario}`, async t => {
      const held = gate(), picture = gate();
      t.after(() => {
        h.setTokenLookup(null);
        clearRequestState();
      });
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (unfinished) {
        api.advance();
        api.intercept = request => request.kind === 'images' ? 500 : 200;
        await manual(id);
        await idle(id);
        assert.equal(stateStore().listFigmaScanState(id)[0].assetsComplete, false);
      }
      const exports = photoOnly ? [] : ['41:1', '41:2'];
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });

      let failing = retry === true, asked = false, fetching = false, waiting = false, added;
      api.intercept = async request => {
        if (request.kind === 'meta' && early && !waiting) {
          waiting = true;
          await held.promise;
        }
        if (request.kind === 'meta' && unversioned && !asked) {
          asked = true;
          return 500;
        }
        if (request.kind === 'cdn' && request.ref === added) {
          if (failing) return 500;
          fetching = true;
          await picture.promise;
        }
        return 200;
      };
      // Only the check's own lookup waits. Package's come after it.
      h.setTokenLookup(async () => {
        if (!early && !waiting) {
          waiting = true;
          await held.promise;
        }
        return h.getStoredToken();
      });
      const check = async () => {
        const starting = scheduled ? null : callIpc('projects:start-watching', id);
        if (scheduled) {
          scheduler.resetBudget();
          scheduler.fire();
        }
        await waitFor(() => waiting, 'no background check');
        await starting;
      };
      let attempt, result, start;
      try {
        if (early) await check();
        added = api.add(1, 'New photo');
        api.advance();
        if (!early) await check();
        if (failing) assert.match((await preScan(id)).error, /could not securely retrieve/i);
        failing = false;
        start = api.requests.length;
        attempt = preScan(id);
        await waitFor(() => fetching, 'Package never requested the photo');
        if (change === 'edit') api.advance();
        else if (change) {
          // The older version never had the new photo.
          api.rewind();
          api.pages[0].images.pop();
          api.pages[0].refs.pop();
        }
        held.release();
        await waitFor(() => pendingScan(id), 'the check did not wait for Package');
        picture.release();
        result = await attempt;
        await waitFor(() => !scheduler.entry(id)?.running && !pendingScan(id), 'check did not land');
      } finally {
        held.release();
        picture.release();
      }
      await idle(id);
      const requests = api.requests.slice(start);
      assert.equal(requests.filter(r => r.kind === 'page' || r.kind === 'full').length, retry ? 0 : 1,
        'the check reads no document');
      assert.equal(result.figmaImport, undefined);
      const entry = stored(id).figmaSession.trackedFiles[0];
      if (change) {
        assert.equal(await status(id), 'waiting');
        assert.match(entry.warning, /^Figma file updated\. Use Scan Now in Settings to read it/);
        if (!photoOnly) {
          assert.match(result.error, /could not securely retrieve/i);
          assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        }
        api.intercept = null;
        if (unversioned) api.show({ ...api.snapshot(), version: 9, minutes: 9 }); // only its next edit settles this
        await hydrate(id);
      } else {
        assert.equal(result.error, undefined);
        assert.equal(await status(id), 'ready');
        assert.equal(entry.warning ?? null, null);
        api.intercept = null;
      }
      await waitFor(() => scheduler.has(id), 'the project did not resume');
      await poll(id, api);
      await confirmAfterPoll(t, id, api, [photo, ...(change === 'rewind' ? [] : [added]), ...exports]);
      checkScope(id, n, api);
    });
  }
}

for (const n of [1, 0]) {
  test(`P0 a verified Package retry stays with its project and file: ${n ? page : full}`, async () => {
    const api = exportFixture();
    const photo = api.add(1, 'Photo');
    const other = await create(api, n);
    await include(other);
    await hydrate(other);
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    // Crate watches one project at a time.
    const watch = async (next, previous) => {
      await callIpcRaw('projects:pause', previous);
      await callIpcRaw('projects:start-watching', next);
      await waitFor(() => scheduler.has(next), 'the project did not resume');
      await idle(next);
    };
    const added = api.add(1, 'New photo');
    api.advance();
    api.intercept = request => request.kind === 'cdn' && request.ref === added ? 500 : 200;
    assert.ok((await preScan(id)).error);
    await idle(id);
    api.intercept = null;
    await hydrate(id);
    await poll(id, api);
    // The same link in another project still has the older artwork.
    await watch(other, id);
    await poll(other, api, 'waiting');
    await watch(id, other);
    await poll(id, api);
    // An excluded photo stays out. It is still captured, so nothing changed.
    await callIpc('projects:remove-file', id, stored(id).files.find(row => row.figmaAssetIdentity === added).path);
    await poll(id, api);
    await hydrate(id);
    await checkPackage(id, api, [photo, '41:1', '41:2']);
  });
}

// The opening click has released the scan slot but has no Review token yet.
// Hold an actual PNG response there and run the production scheduler callback.
for (const scenario of ['older check', 'older check whole', 'unchanged', 'edit', 'edit whole', 'edit after progress', 'pause']) {
  test(`P0 background check during Package render: ${scenario}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    const photo = api.add(1, 'Photo');
    const id = await create(api, scenario.endsWith('whole') ? 0 : 1);
    await include(id);
    await idle(id);
    const older = scenario.startsWith('older');
    const changed = scenario.startsWith('edit');
    const progress = scenario === 'edit after progress';
    // Both old and new observations can carry the same deferral.
    if (older || progress) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
    const edit = () => {
      const bytes = png('Updated logo', 8);
      api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
      api.advance();
    };
    const meta = gate(), pngResponse = gate();
    let checking = false, downloading = false;
    api.intercept = async request => {
      if (request.kind === 'meta' && !checking) {
        checking = true;
        if (older) await meta.promise;
        if (progress) elapsed += 11000; // exhaust only the first relay slice
      }
      if (request.kind === 'cdn' && request.ref === '41:1') {
        downloading = true;
        await pngResponse.promise;
      }
      return 200;
    };
    const poll = () => {
      scheduler.resetBudget();
      scheduler.fire();
      assert.equal(scheduler.entry(id).running, true);
    };
    let attempt;
    try {
      if (older) {
        poll();
        await waitFor(() => checking, 'old metadata request never started');
        edit(); // Package reads the newer revision before the response arrives.
      }
      if (progress) {
        const first = await preScan(id);
        assert.equal(first.figmaImport?.outcome, 'running');
        assert.equal(first.figmaImport.phase, 'hydrating');
      }
      attempt = preScan(id);
      await waitFor(() => downloading, 'Package never requested the logo');
      if (scenario === 'pause') {
        await callIpcRaw('projects:pause', id);
      } else {
        const start = api.requests.length;
        if (changed) edit();
        if (older) meta.release();
        else poll();
        await waitFor(() => !scheduler.entry(id).running, 'version check did not finish');
        assert.deepEqual(api.requests.slice(start).map(r => r.kind), older ? [] : ['meta']);
      }
    } finally {
      meta.release();
      pngResponse.release();
      api.intercept = null;
    }
    const result = await attempt;
    await idle(id);
    if (scenario === 'pause') {
      assert.equal(result.figmaImport?.outcome, 'stopped');
      assert.equal(stored(id).status, 'paused');
      return;
    }
    // A stopped result would dismiss the click before the renderer asks for Review.
    assert.equal(result.figmaImport, undefined);
    if (changed) {
      assert.match(result.error, /could not securely retrieve all Figma assets/i);
      const review = await callIpcRaw('projects:prepare-package-review', id);
      assert.equal(review.token, undefined);
      assert.equal(review.error, result.error);
      assert.equal(stored(id).figmaSession.trackedFiles[0].failureCategory, 'figma-changed');
      await hydrate(id);
    } else {
      assert.equal(result.error, undefined);
    }
    await confirmAfterPoll(t, id, api, [photo, '41:1', '41:2']);
  });
}

// A response can arrive after the renderer got progress but before its next
// poll. Check the IPC gates directly, including a Review from before the edit.
for (const [code, late] of [[401, false], [401, true], [500, true], ['missing', true], [429, true]]) {
  test(`P0 rejected render ${code} ${late ? 'after progress' : 'during Package'} blocks Review and output until retry`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    const photo = api.add(1, 'Photo');
    const id = await create(api, 1);
    await include(id);
    await hydrate(id);
    const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'failed-render-'));
    const old = await callIpcRaw('projects:prepare-package-review', id, output);
    assert.ok(old.token);
    const original = api.render;
    const hold = gate();
    let requested = false;
    try {
      api.advance();
      if (code === 'missing') api.render = ids => ({ ...original(ids), '41:1': null });
      api.intercept = async request => {
        // Spend the relay's time budget before hydration. Keep the render
        // pending until the real relay timer has returned progress.
        if (late && request.kind === 'meta') elapsed += 11000;
        if (request.kind !== 'render') return 200;
        requested = true;
        if (late) await hold.promise;
        return code === 'missing' ? 200 : code;
      };
      const result = await preScan(id);
      if (late) {
        assert.equal(result.figmaImport?.outcome, 'running');
        assert.equal(result.figmaImport.phase, 'hydrating');
        await waitFor(() => requested, 'render request never began');
        assert.ok(h.sfi().maps().transferBlocks.has(id), 'still blocked during the render');
        const pending = await callIpcRaw('projects:prepare-package-review', id, output);
        assert.equal(pending.token, undefined);
        assert.ok(pending.error);
        hold.release();
      }
      await idle(id);
      assert.ok(requested);
      if (code === 401 || code === 429) {
        assert.equal(stored(id).figmaSession.trackedFiles[0].lockStatus, 'unresolved');
      }
      const packaged = await callIpcRaw('projects:package', id, output, old.token);
      const review = await callIpcRaw('projects:prepare-package-review', id, output);
      assert.equal(review.token, undefined);
      assert.ok(review.error);
      assert.equal(packaged.error, review.error);
      assert.deepEqual(fs.readdirSync(output), []);
      if (!late) assert.equal(result.error, review.error);
      if (code === 'missing') assert.equal(review.error, 'figma_assets_unavailable');
      else assert.match(review.error, /could not securely retrieve all Figma assets/i);
      assert.notEqual(await status(id), 'ready');
      if (late && (code === 401 || code === 429)) {
        forgetSummaries(id);
        assert.ok(h.sfi().maps().transferBlocks.delete(id));
        const afterReset = await callIpcRaw('projects:prepare-package-review', id, output);
        assert.equal(afterReset.token, undefined);
        assert.equal(afterReset.error, review.error, 'the saved lock must still block Review');
      }
    } finally {
      hold.release();
      if (code === 429) elapsed += 31000;
      api.intercept = null;
      api.render = original;
      await callIpcRaw('projects:package-review-closed', id, old.token);
      fs.rmSync(output, { recursive: true, force: true });
    }
    await hydrate(id);
    await idle(id);
    await checkPackage(id, api, [photo, '41:1', '41:2']);
    assert.equal(await status(id), 'ready');
  });
}

for (const fault of ['scan-state', 'reused-summary']) {
  test(`Completeness a moved photo stays out even if retirement is deferred by ${fault}`, async () => {
    const api = fixture();
    if (fault === 'scan-state') api.timestampOnly = true;
    const id = await baseline(api, 1);
    const [first, other] = api.pages;
    other.images.push(first.images.pop());
    other.refs.push(first.refs.pop());
    api.advance();
    const state = stateStore();
    const write = state.putFigmaScanState;
    if (fault === 'reused-summary') {
      api.omitted = first.refs[0];
      await manual(id);
      await idle(id);
      api.omitted = null;
    }
    try {
      if (fault === 'scan-state') state.putFigmaScanState = () => false;
      await hydrate(id);
    } finally {
      state.putFigmaScanState = write;
    }
    await checkPackage(id, api, api.expected(1));
  });
}

// ---------- Problems reported on #514, one case each ----------
// Figma answers the version check (/meta, or depth=1 after a 404) and the
// document on their own. Crate must not call an unchanged file edited, and must
// not show, review or package contents that are not current. `before` is the
// imported file, `after` the same file with one more photo.
const refusal = 'Crate could not securely retrieve all Figma assets. No package was written. Try again.';
const missingMeta = ({ kind }) => kind === 'meta' ? 404 : 200;

// The file after one more edit. Figma still answers with the one before it.
function nextEdit(api, exports) {
  const before = api.snapshot();
  api.add(1, `Photo ${before.version + 1}`);
  if (exports) {
    api.pages[0].images.push({ id: `42:${before.version}`, name: `Export ${before.version + 1}`, type: 'VECTOR' });
    addExport(api, api.pages[0].images.at(-1));
  }
  api.advance();
  const after = api.snapshot();
  api.show(before);
  return after;
}

async function read(id, scan) {
  const result = await scan(id);
  await idle(id);
  return result;
}

async function refused(id, shown) {
  const review = await callIpcRaw('projects:prepare-package-review', id);
  assert.equal(review.token, undefined, 'Review opened on contents that are not current');
  assert.equal(review.error, refusal);
  if (shown) assert.equal(await status(id), shown);
}

async function background(id) {
  scheduler.resetBudget();
  scheduler.fire();
  await waitFor(() => !scheduler.entry(id).running, 'the check did not finish');
}

// Each case returns what Figma shows in the end. From there one normal click
// must be enough for Review and the package.
function reported(name, run, { exports = false, n = 1 } = {}) {
  test(`P0 ${name}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    if (!exports) api.pages[0].images.length = 0;
    api.add(1, 'Photo');
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const last = await run({ t, api, id, before: api.snapshot(), after: nextEdit(api, exports) });
    if (!last) return;
    api.serve = api.intercept = null;
    api.show(last);
    await hydrate(id);
    await confirmAfterPoll(t, id, api, [...last.refs, ...last.images.filter(node => node.exportSettings).map(node => node.id)]);
  });
}

// #517: make the answer to each request independent of the last successful import.
reported('#517 a newer document counts while its image map is still pending', async ({ api, id, before, after }) => {
  api.serve = { meta: before, document: after };
  const hold = holdMap(api);
  const scan = manual(id);
  try {
    await waitFor(() => !api.intercept, 'new document did not reach the image map');
    api.serve = { document: before };
    const review = await callIpcRaw('projects:prepare-package-review', id);
    if (review.token) await callIpcRaw('projects:package-review-closed', id, review.token);
    assert.equal(review.token, undefined);
    assert.equal(review.error, refusal);
  } finally {
    hold.release();
    await scan;
    await idle(id);
  }
  return after;
});

for (const n of [1, 0]) {
  reported(`#517 restart with a Review opened before Scan Now in ${n ? page : full}`, async ({ t, api, id, after }) => {
    restart();
    const out = fs.mkdtempSync(path.join(h.TEST_HOME, 'restart-confirm-'));
    t.after(() => fs.rmSync(out, { recursive: true, force: true }));
    const review = await callIpcRaw('projects:prepare-package-review', id, out);
    assert.ok(review.token, review.error);
    api.show(after);
    const hold = holdMap(api);
    const scan = manual(id);
    try {
      await waitFor(() => !api.intercept, 'image map did not start');
      const result = await callIpcRaw('projects:package', id, out, review.token);
      assert.equal(result.error, refusal);
      assert.deepEqual(fs.readdirSync(out), []);
    } finally {
      await callIpcRaw('projects:package-review-closed', id, review.token);
      hold.release();
      await scan;
      await idle(id);
    }
    return after;
  }, { n });

  const cases = ['edit', 'lagging check', 'empty check', 'paused Package', 'unchanged'];
  if (h.SFI_BACKEND === 'sqlite') cases.push('lookup failure');
  for (const scenario of cases) {
    reported(`#517 restart before ${scenario} in ${n ? page : full}`, async ({ t, api, id, before, after }) => {
      restart();
      const paused = scenario === 'paused Package';
      const document = paused || scenario === 'edit' || scenario === 'lagging check' ? after : before;
      api.serve = { document, meta: scenario === 'lagging check' ? before : document };
      if (scenario === 'empty check') api.rawMeta = {};
      const hold = holdMap(api);
      if (scenario === 'lookup failure') {
        const lookups = failLookups(t), intercept = api.intercept;
        api.intercept = request => {
          if (request.kind === 'meta') lookups.fail(2); // The read and its immediate retry.
          return intercept(request);
        };
      }
      const scan = paused ? preScan(id) : manual(id);
      try {
        await waitFor(() => !api.intercept, 'image map did not start');
        if (paused) await callIpcRaw('projects:pause', id);
        else if (scenario === 'unchanged' && h.SFI_BACKEND === 'sqlite') {
          assert.deepEqual(await reviewNames(id), ['Photo.png']);
        } else {
          // The fallback store loses its scan row at restart.
          const review = await callIpcRaw('projects:prepare-package-review', id);
          if (review.token) await callIpcRaw('projects:package-review-closed', id, review.token);
          assert.equal(review.token, undefined);
          assert.equal(review.error, refusal);
        }
      } finally {
        hold.release();
        await scan;
        await idle(id);
        delete api.rawMeta;
      }
      if (paused) {
        assert.equal(stored(id).status, 'paused');
        await refused(id);
        await callIpcRaw('projects:start-watching', id);
        await waitFor(() => scheduler.has(id), 'the project did not resume');
      }
      return document;
    }, { n });
  }
}

for (const fault of ['lookup failed', 'older component', 'newer component']) {
  test(`P0 #517 page with ${fault} cannot authorize stale artwork`, async () => {
    const api = fixture();
    const id = await baseline(api, 1);
    const before = api.snapshot();
    api.add(1, 'New photo');
    api.advance();
    const after = api.snapshot();
    api.serve = { document: after, meta: fault === 'lookup failed' ? before : after };
    if (fault === 'lookup failed') api.intercept = request => request.kind === 'nodes' ? 500 : 200;
    else api.componentVersion = fault === 'older component' ? '1' : '3';
    await read(id, manual);
    if (fault === 'lookup failed') {
      api.intercept = null;
      api.serve = { document: before };
    }
    await read(id, preScan);
    await refused(id);
    delete api.componentVersion;
    api.serve = { document: after };
    if (fault === 'newer component') {
      // A later page and component can agree on 2 while Figma is catching
      // up. Neither can undo the evidence of revision 3.
      await read(id, preScan);
      await refused(id);
      api.serve = null;
      api.show(after);
      api.advance();
    }
    await hydrate(id);
    await checkPackage(id, api, api.expected(1));
  });
}

reported('#517 a legacy page inventory is reverified once', async ({ api, id, before }) => {
  const state = stateStore();
  const [row] = state.listFigmaScanState(id);
  delete row.componentsVerified;
  state.putFigmaScanState(row);
  forgetFacts();
  forgetSummaries(id);
  await refused(id);
  for (const expected of [1, 0]) {
    const start = api.requests.length;
    await hydrate(id);
    assert.equal(api.requests.slice(start).filter(r => r.kind === 'page').length, expected);
  }
  return before;
});

if (h.SFI_BACKEND === 'sqlite') {
  reported('#517 failed initial lookups cannot roll a saved scan back', async ({ t, api, id, before, after }) => {
    api.show(after);
    await hydrate(id);
    restart();
    api.show(before);
    const lookups = failLookups(t);
    api.intercept = ({ kind }) => {
      if (kind === 'meta') {
        lookups.fail(2); // The Package decision's lookup and retry, after any page hints.
        api.intercept = null;
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await read(id, preScan);
      await refused(id);
      assert.deepEqual(sorted(stored(id).files.map(file => file.figmaAssetIdentity)), sorted(after.refs));
    }
    return after;
  });
}

for (const n of [1, 0]) {
  test(`P0 #517 prototype uses only the successful candidate in ${n ? page : full}`, async () => {
    const primary = exportFixture(), alternate = exportFixture();
    for (const api of [primary, alternate]) api.pages[0].images.length = 0;
    primary.add(1, 'Canonical');
    const other = alternate.add(1, 'Fallback');
    const exportNode = { id: '48:7', name: 'Fallback mark', type: 'VECTOR' };
    alternate.pages[0].images.push(exportNode);
    addExport(alternate, exportNode);
    const fetch = primary.fetch;
    primary.fetch = (url, options) => {
      const text = String(url);
      return text.includes('DesignSuite33') || text.includes(other) || text.includes(exportNode.id)
        ? alternate.fetch(text.replace('DesignSuite33', key), options) : fetch(url, options);
    };
    const id = await create(primary, n, `https://www.figma.com/proto/DesignSuite33/Preview?node-id=1-1&file-key=${key}`);
    await include(id);
    await hydrate(id);
    assert.deepEqual(await reviewNames(id), ['Canonical.png']);
    // The route file is a different document even if its version matches.
    // A failed image map must not transfer the primary's proof to the route.
    assert.equal(primary.snapshot().version, alternate.snapshot().version);
    primary.intercept = ({ kind }) => ['meta', 'depth', 'full', 'page'].includes(kind) ? 404 : 200;
    alternate.intercept = ({ kind }) => kind === 'images' ? 500 : 200;
    await read(id, manual);
    const switched = stored(id).figmaSession.trackedFiles[0];
    assert.equal(switched.resolvedKey, 'DesignSuite33');
    assert.equal(switched.assetFetchStatus, 'failed');
    await refused(id);
    alternate.intercept = null;
    primary.advance();
    primary.intercept = ({ kind }) => ['full', 'page'].includes(kind) ? 404 : 200;
    await hydrate(id);
    assert.equal(stored(id).figmaSession.trackedFiles[0].resolvedKey, 'DesignSuite33');
    await checkPackage(id, alternate, [other, exportNode.id]);
    primary.intercept = null;
    await hydrate(id);
    await checkPackage(id, primary, primary.expected());
  });
}

reported('#517 an edit during Review preparation retires its token', async ({ api, id, after }) => {
  globalThis.__crateSfiDuringIssue = async () => {
    api.show(after);
    await background(id);
  };
  await refused(id);
  assert.equal(h.sfi().maps().reviewTokens.has(id), false);
  return after;
});

for (const metadata of [{ version: ['2'] }, { version: ' 2 ' }, {}]) {
  reported(`#517 unverified metadata ${JSON.stringify(metadata)} cannot confirm unchanged photos`, async ({ api, id, after }) => {
    api.rawMeta = metadata;
    await background(id);
    await refused(id);
    delete api.rawMeta;
    return after;
  });
}

// The bug itself. A first import, Scan Now and Package each save what they read.
test('P0 one 404 on the version check is no edit', async t => {
  t.after(() => clearRequestState());
  const api = exportFixture();
  api.add(1, 'Photo');
  let missing = true;
  api.intercept = ({ kind }) => {
    if (kind !== 'meta' || !missing) return 200;
    missing = false;
    return 404;
  };
  const id = await create(api, 1);
  await include(id);
  for (const scan of [null, manual, preScan]) {
    if (scan) {
      missing = true;
      api.advance();
      await read(id, scan);
    }
    assert.equal(missing, false);
    await poll(id, api, 'ready');
  }
  await confirmAfterPoll(t, id, api, [...api.expected(1), '41:1', '41:2']);
});

// Scan Now read another version while Package worked after a 404. The next one
// hid its edit. The one before gave Package its list of exports.
for (const other of ['next', 'older']) {
  reported(`Scan Now reads the ${other} version while Package works after a 404`, async ({ api, id, before, after }) => {
    const slow = gate(), picture = gate(), seen = {};
    if (other === 'next') api.show(after);
    api.intercept = async ({ kind }) => {
      const nth = seen[kind] = (seen[kind] || 0) + 1;
      if (kind === 'depth' && nth === 1) await slow.promise; // Scan Now's
      if (kind === 'depth' && nth === 2) api.show(after); // before Package's document
      if (kind === 'cdn') await picture.promise;
      return missingMeta({ kind });
    };
    const scan = manual(id);
    await waitFor(() => seen.depth, 'Scan Now never asked');
    const click = preScan(id);
    await waitFor(() => seen.cdn, 'Package never requested the photo');
    const kept = keptDocument(id), newest = other === 'next' ? nextEdit(api) : after;
    api.show(other === 'next' ? newest : before);
    slow.release();
    await waitFor(() => keptDocument(id) !== kept, 'Scan Now kept no document');
    if (other === 'older') api.show(after);
    picture.release();
    await Promise.all([click, scan]);
    await idle(id);
    if (other === 'next') {
      api.intercept = null;
      api.show(newest);
      await poll(id, api, 'waiting');
    }
    await refused(id);
    return newest;
  }, { exports: other === 'older' });
}

reported('a second 404 names the version before the import', async ({ api, id, before, after }) => {
  api.intercept = missingMeta;
  api.serve = { depth: before, document: after };
  await read(id, manual);
  api.serve = { document: before };
  assert.equal((await read(id, preScan)).error, refusal, 'Package took the import for the older version');
  return after;
});

reported('a stopped click after a 404 does not make the next check see an edit', async ({ api, id, before }) => {
  api.intercept = missingMeta;
  await read(id, manual);
  onceReadNumbered(id, () => callIpcRaw('projects:pause', id));
  assert.equal(await preScan(id), null);
  await callIpcRaw('projects:start-watching', id);
  await waitFor(() => scheduler.has(id), 'the project did not resume');
  await hydrate(id);
  api.intercept = null;
  await poll(id, api, 'ready');
  return before;
});

// The import is newer than its check, and a Scan Now during the click keeps the
// older document. A failed lookup hid that the two do not belong together.
reported('a failed lookup does not mix an import with the document of another version', async ({ t, api, id, before, after }) => {
  const answer = gate(), lookups = failLookups(t);
  api.serve = { meta: before, document: after };
  await read(id, manual);
  api.serve = { document: before };
  let asked = 0;
  api.intercept = async ({ kind }) => {
    if (kind !== 'meta') return 200;
    asked += 1;
    if (asked === 1) await answer.promise;
    if (asked !== 2) lookups.fail(1); // Scan Now asks second
    return 200;
  };
  const kept = keptDocument(id), click = preScan(id);
  await waitFor(() => asked, 'Package never asked');
  const scan = manual(id);
  await waitFor(() => keptDocument(id) !== kept, 'Scan Now kept no document');
  answer.release();
  await Promise.all([click, scan]);
  await idle(id);
  await refused(id);
  return after;
}, { exports: true });

function failLookups(t) {
  const store = stateStore(), get = store.getFigmaScanState;
  let failures = 0;
  store.getFigmaScanState = function (...key) {
    if (failures-- > 0) throw new Error('synthetic lookup failure');
    return get.apply(this, key);
  };
  t.after(() => { store.getFigmaScanState = get; });
  return { fail(count) { failures = count; } };
}

reported('a restart after a 404 that named the version before the import', async ({ api, id, before, after }) => {
  api.intercept = missingMeta;
  api.serve = { depth: before, document: after };
  await read(id, manual);
  restart();
  api.serve = { document: before };
  await hydrate(id);
  exact(await reviewNames(id), names(api, before.refs), 'review inventory');
  return before;
});

for (const failures of [0, 9]) {
  reported(`no Review after an edit that only a check has seen${failures ? ', with failed lookups' : ''}`, async ({ t, api, id, after }) => {
    const lookups = failLookups(t);
    await hydrate(id);
    api.show(after);
    lookups.fail(failures);
    await background(id);
    await refused(id, 'waiting');
    lookups.fail(0);
    return after;
  });
}

reported('an older document settles no edit and removes no photo', async ({ api, id, before, after }) => {
  api.show(after);
  await hydrate(id);
  const newest = nextEdit(api);
  api.show(newest);
  await poll(id, api, 'waiting');
  api.serve = { meta: newest, document: before };
  for (const scan of [manual, preScan]) {
    await read(id, scan);
    await refused(id, 'waiting');
    assert.deepEqual(sorted(stored(id).files.map(file => file.figmaAssetIdentity)), sorted(after.refs));
  }
  return newest;
});

reported('a document without a version leaves no import to reuse', async ({ api, id, before, after }) => {
  api.documentVersion = null;
  api.serve = { meta: before, document: after };
  await read(id, manual);
  delete api.documentVersion;
  return before;
});

reported('a scan that was not saved, a restart and the older version again', async ({ t, api, id, before, after }) => {
  const store = stateStore(), put = store.putFigmaScanState;
  t.after(() => { store.putFigmaScanState = put; });
  api.intercept = missingMeta;
  await read(id, manual);
  api.intercept = null;
  api.show(after);
  store.putFigmaScanState = () => false;
  await read(id, manual);
  store.putFigmaScanState = put;
  restart();
  api.show(before);
  await poll(id, api, 'pending');
  await refused(id);
  return after;
});

reported('the same edit time twice, without a version', async ({ api, id, after }) => {
  api.timestampOnly = true;
  await hydrate(id);
  api.show(after);
  await poll(id, api, 'pending');
  await refused(id);
  return after;
});

reported('a photo fails in a Scan Now behind an open Review', async ({ api, id, after }) => {
  const review = await callIpcRaw('projects:prepare-package-review', id);
  api.show(after);
  api.intercept = ({ kind }) => kind === 'cdn' ? 500 : 200;
  await manual(id);
  assert.ok(pendingScan(id), 'the scan did not wait');
  await background(id);
  await callIpcRaw('projects:package-review-closed', id, review.token);
  await idle(id);
  await refused(id, 'incomplete');
  return after;
});

reported('Scan Now of a new link settles an edit seen in the old file', async ({ api, id, after }) => {
  const other = exportFixture();
  other.pages[0].images.length = 0;
  other.add(1, 'Other photo');
  api.show(after);
  await poll(id, api, 'waiting');
  h.setFetchHandler((url, options) => {
    const text = String(url), mine = text.includes('DesignSuite33') || other.assets.has(path.basename(text, '.png'));
    return mine ? other.fetch(text.replace('DesignSuite33', key), options) : api.fetch(url, options);
  });
  other.intercept = ({ kind }) => kind === 'full' ? 500 : 200;
  const url = link(1, 'page-id').replace(key, 'DesignSuite33');
  assert.equal((await callIpc('projects:set-figma-link', id, { action: 'replace', scopeMode: full, url })).success, true);
  await idle(id);
  await refused(id); // nothing has read the new file yet
  other.intercept = null;
  await read(id, manual);
  assert.equal(await status(id), 'ready');
  assert.deepEqual(await reviewNames(id), ['Other photo.png', 'Photo.png']);
}, { n: 0 });

// The read worked, but saving the project without the replaced photo failed.
for (const [by, scan] of [['Package', preScan], ['Scan Now', manual], ['a first import', manual]]) {
  reported(`a photo that ${by} fails to remove after a restart`, async ({ t, api, id, after }) => {
    const store = projectStore(), method = h.SFI_BACKEND === 'sqlite' ? 'upsertProject' : 'set', write = store[method];
    t.after(() => { store[method] = write; });
    const [replaced, ...refs] = after.refs, edited = { ...after, refs, images: after.images.slice(1) };
    if (by === 'a first import') markProvisional(id);
    restart();
    api.show(edited);
    let failed = 0;
    store[method] = function (...args) {
      const row = method === 'set' ? args[0] === 'projects' && args[1].find(project => project.id === id) : args[0];
      if (row?.id === id && !row.files.some(file => file.figmaAssetIdentity === replaced)) {
        failed++;
        throw new Error('Synthetic project write failure');
      }
      return write.apply(this, args);
    };
    await read(id, scan);
    store[method] = write;
    assert.equal(failed, 1, 'the project write was not reached');
    await refused(id, 'pending');
    return edited;
  });
}

function connect(api) {
  h.setToken('fixture-only');
  h.setUseRealAutoTrackScan(true);
  // The harness defaults to a successful preflight. Route that through the
  // production validator too, with only the credential lookup substituted.
  const parser = new FigmaParser();
  parser.getStoredToken = async () => h.getStoredToken();
  h.setLinkValidation((...args) => parser.validateTrackedFileScope(...args));
  h.setFetchHandler(api.fetch);
}

async function create(api, n, url = link(n || 1)) {
  connect(api);
  // Each independent fixture starts with a fresh synthetic account quota.
  // All reviews and packages within it use the normal entitlement checks.
  resetUsage();
  const project = await callIpc('projects:create', 'Campaign', 'branding', n ? page : full, url);
  assert.ok(project.id, project.error);
  const id = project.id;
  await waitFor(() => scheduler.has(id) && h.rendererMessages.some(m =>
    m.channel === 'figma:scan-complete' && m.data.projectId === id), 'link-save scan did not finish', 15000);
  await idle(id);
  assert.equal(h.sfi().classify(id), 'established');
  assert.deepEqual(api.unexpected, []);
  return id;
}

async function status(id) {
  const workspace = await callIpc('projects:get-asset-workspace', id);
  return workspace.trackedFigmaFiles[0].figmaScanStatus;
}

function checkScope(id, n, api) {
  const project = stored(id);
  const entry = project.figmaSession.trackedFiles[0];
  assert.equal(project.figmaScopeMode, n ? page : full);
  assert.equal(entry.lockStatus, n ? 'locked' : full);
  if (n) {
    assert.equal(entry.lockedPageId, `1:${n}`);
    assert.equal(entry.lockedPageName, api.pages[n - 1].canvas.name);
  }
  assert.deepEqual(api.unexpected, []);
  assert.equal(busy(id), false);
}

async function poll(id, api, expectedStatus = 'ready') {
  const start = api.requests.length;
  // A synthetic early timer fire has had no minute to refill its buckets.
  scheduler.resetBudget();
  scheduler.fire();
  assert.equal(scheduler.entry(id).running, true);
  await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
  assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
  assert.equal(await status(id), expectedStatus);
}

async function include(id) {
  const result = await callIpc('projects:set-existing-assets-decision', id, 'include');
  assert.equal(result.success, true, result.error);
}

async function hydrate(id) {
  let result = await preScan(id);
  while (['started', 'running'].includes(result?.figmaImport?.outcome)) result = await preScan(id);
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.equal(result.figmaImport, undefined);
}

async function reviewNames(id, output) {
  const review = await callIpcRaw('projects:prepare-package-review', id, output);
  assert.ok(review.token, review.error);
  try {
    // TEXT styles name fonts, but this reader supplies no font binaries.
    // Count the separate font review too, so sibling styles cannot slip in.
    assert.equal(review.materializable, true);
    assert.equal(review.totalFiles, review.files.length);
    assert.deepEqual(review.fonts?.rows || [], []);
    assert.ok(review.files.every(row => row.status === 'ready'));
    const names = sorted(review.files.map(row => row.name));
    if (output) {
      const result = await callIpcRaw('projects:package', id, output, review.token);
      assert.equal(result.success, true, result.error);
      assert.equal(result.copiedCount, names.length);
      return { names, folder: result.folderPath };
    }
    return names;
  } finally {
    await callIpcRaw('projects:package-review-closed', id, review.token);
  }
}

async function checkPackage(id, api, refs) {
  const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'package-'));
  try {
    const { names: reviewed, folder } = await reviewNames(id, output);
    exact(reviewed, names(api, refs), 'review inventory');
    checkPackageFiles(folder, api, refs);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
}

function checkPackageFiles(folder, api, refs) {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name !== 'crate-provenance.json');
  exact(files.map(entry => entry.name), names(api, refs), 'package inventory');
  const hashes = new Map(refs.map(ref => [api.assets.get(ref).name + '.png', api.assets.get(ref).hash]));
  for (const entry of files) {
    assert.equal(sha(fs.readFileSync(path.join(entry.parentPath, entry.name))), hashes.get(entry.name), entry.name);
  }
}

function exact(actual, expected, label) {
  const want = new Set(expected);
  const seen = new Set(actual);
  const extra = actual.filter(value => !want.has(value));
  const missing = expected.filter(value => !seen.has(value));
  assert.deepEqual(sorted(actual), sorted(expected),
    `${label}: ${actual.length} vs ${expected.length}, duplicates=${actual.length - seen.size}, extra=${extra.slice(0, 4)}, missing=${missing.slice(0, 4)}`);
}

function inventory(id, api, refs, { deferred = false, n = 0 } = {}) {
  const project = stored(id);
  assert.deepEqual(project.pendingFiles || [], []);
  const rows = project.files;
  exact(rows.map(row => row.figmaAssetIdentity), refs, 'persisted Figma rows');
  const paths = [];
  for (const row of rows) {
    assert.equal(row.source, 'figma-auto');
    assert.equal(row.figmaFileKey, key);
    if (n) assert.equal(row.figmaPageId, `1:${n}`);
    const asset = api.assets.get(row.figmaAssetIdentity);
    if (deferred) {
      assert.equal(row.figmaBytesDeferred, true);
      assert.equal(row.path, null);
    } else {
      assert.equal(row.name, asset.name + '.png');
      assert.equal(path.dirname(row.path), cache(id));
      assert.equal(sha(fs.readFileSync(row.path)), asset.hash, asset.name);
      paths.push(path.basename(row.path));
    }
  }
  exact(fs.existsSync(cache(id)) ? fs.readdirSync(cache(id)) : [], paths, 'cache inventory');
}

const names = (api, refs) => refs.map(ref => api.assets.get(ref).name + '.png');
const downloads = requests => requests.filter(r => r.kind === 'cdn').map(r => r.ref);
const sum = (requests, field) => requests.reduce((total, r) => total + r[field], 0);
function checkRead(requests, n) {
  const documents = requests.filter(r => ['full', 'page', 'nodes'].includes(r.kind));
  assert.deepEqual(documents.map(r => [r.kind, r.ids]), n ? [['page', `1:${n}`], ['nodes', '9:1']] : [['full', null]]);
  assert.equal(requests.filter(r => r.kind === 'images').length, 1);
}

async function baseline(api, n) {
  const id = await create(api, n);
  checkScope(id, n, api);
  checkRead(api.requests, n);
  inventory(id, api, api.expected(n), { deferred: true, n });
  await include(id);
  await hydrate(id);
  exact(downloads(api.requests), api.expected(n), 'first downloads');
  inventory(id, api, api.expected(n), { n });
  return id;
}

test('Figma-only Review cannot replace a newer token when the older prepare resumes', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'latest-'));
  const prepare = () => callIpcRaw('projects:prepare-package-review', id, output);
  let newer;
  globalThis.__crateSfiBeforeIssue = async () => { newer = await prepare(); };
  try {
    const older = await prepare();
    assert.ok(newer?.token, newer?.error);
    assert.equal(older.error, 'package_review_changed');
    assert.equal(older.token, undefined);
    const result = await callIpcRaw('projects:package', id, output, newer.token);
    assert.equal(result.success, true, result.error);
    checkPackageFiles(result.folderPath, api, api.expected(1));
  } finally {
    globalThis.__crateSfiBeforeIssue = null;
    fs.rmSync(output, { recursive: true, force: true });
  }
});

async function largePhotoReview() {
  const api = fixture();
  for (let i = 0; i < 256; i++) api.add(1, 'Landscape ' + i);
  const id = await baseline(api, 1);
  scheduler.unregister(id);
  return { api, id };
}

for (const included of [true, false]) {
  test('Figma-only Review uses the settled scan when a local asset enters ' + (included ? 'Included' : 'Needs Review'), async () => {
    const { id, api } = await largePhotoReview();
    const local = path.join(h.TEST_HOME, 'settled-local.png');
    fs.writeFileSync(local, png('local photo', 8));
    const row = { source: 'manual-browse', path: local, name: path.basename(local), ext: '.png' };
    const expected = names(api, api.expected(1));
    if (included) expected.push(row.name);
    let request;
    scanInFlight.add(id);
    try {
      request = callIpcRaw('projects:prepare-package-review', id);
      h.sfi().mutate(id, project => {
        const rows = included ? project.files : (project.pendingFiles ||= []);
        rows.push(row);
      });
    } finally {
      scanInFlight.delete(id);
    }
    const review = await request;
    assert.ok(review.token, review.error);
    exact(review.files.map(file => file.name), expected, 'first Review after scan');
    await callIpcRaw('projects:package-review-closed', id, review.token);
  });
}

test('Figma-only Review yields after the initial and settled reads of a large photo list', async () => {
  const { api, id } = await largePhotoReview();
  // Count reads made by this prepare only. A startup poll can run between
  // batches and read the same project, even without changing its revision.
  const preparing = new AsyncLocalStorage();
  const store = projectStore();
  const method = h.SFI_BACKEND === 'sqlite' ? 'getProjectById' : 'get';
  const read = store[method];
  let reads = 0;
  store[method] = function (key, ...args) {
    if (preparing.getStore() && (key === id || key === 'projects')) reads++;
    return read.call(this, key, ...args);
  };
  const firstTurn = new Promise(resolve => setImmediate(() => resolve(reads)));
  const initialRevision = store.getProjectRevisionById?.(id);
  let readsAtIssue, readsAtDisplay, revision, review;
  globalThis.__crateSfiBeforeIssue = () => { readsAtIssue = reads; };
  globalThis.__crateSfiDuringIssue = () => {
    readsAtDisplay = reads;
    revision = store.getProjectRevisionById?.(id);
  };
  try {
    review = await preparing.run(true, callIpcRaw, 'projects:prepare-package-review', id);
    assert.ok(review.token, review.error);
    exact(review.files.map(row => row.name), names(api, api.expected(1)), 'large cached Review');
    const count = await firstTurn;
    // Fallback also loads projects to confirm the sole Watching project.
    const limit = h.SFI_BACKEND === 'sqlite' ? 2 : 3;
    assert.ok(count > 0 && count <= limit, 'full project reads before yielding: ' + count);
    assert.ok(readsAtIssue >= count);
    if (Number.isSafeInteger(initialRevision) && initialRevision === revision) {
      assert.equal(readsAtDisplay, readsAtIssue, 'reuse the unchanged SQLite manifest read before display');
    }
    if (h.SFI_BACKEND === 'sqlite' && revision === store.getProjectRevisionById(id)) {
      assert.equal(reads, readsAtDisplay, 'unchanged SQLite revision needs no final JSON parse');
    } else {
      assert.ok(reads > readsAtDisplay, 'a changed or unversioned project must be read again');
    }
  } finally {
    globalThis.__crateSfiDuringIssue = null;
    globalThis.__crateSfiBeforeIssue = null;
    store[method] = read;
    preparing.disable();
    if (review?.token) await callIpcRaw('projects:package-review-closed', id, review.token);
  }
});

test('Figma-only Review handles other work before issuance and preserves the full package', async () => {
  const { api, id } = await largePhotoReview();
  const start = api.requests.length;
  let turns = 0, beforeIssue = 0;
  const tick = () => { turns++; timer = setImmediate(tick); };
  let timer = setImmediate(tick);
  globalThis.__crateSfiBeforeIssue = () => { beforeIssue = turns; };
  try {
    await checkPackage(id, api, api.expected(1));
    assert.ok(beforeIssue >= 2, 'large cached Review should yield during preparation');
    assert.equal(api.requests.length, start);
  } finally {
    clearImmediate(timer);
    globalThis.__crateSfiBeforeIssue = null;
  }
});

for (const change of ['pause', 'relink', 'account', 'exclude', 'reading', 'transfer', 'page lock']) {
  test('Figma-only Review refuses an interrupted photo list on ' + change, async () => {
    const { id } = await largePhotoReview();
    const first = stored(id).files[0];
    let interrupted = false;
    globalThis.__crateSfiDuringIssue = async () => {
      if (change === 'pause') await callIpcRaw('projects:pause', id);
      if (change === 'relink') await setLink(id, 2);
      if (change === 'account') h.bumpAccountGeneration();
      if (change === 'exclude') await callIpc('projects:remove-file', id, first.fileId);
      if (change === 'page lock') {
        h.sfi().mutate(id, project => { project.figmaSession.trackedFiles[0].lockStatus = 'unresolved'; });
      }
      if (change === 'reading' || change === 'transfer') {
        h.sfi().maps().transferBlocks.set(id, change === 'reading' ? 'figma_still_reading' : refusal);
        advanceFigmaScopeRevision(id);
      }
      interrupted = true;
    };
    try {
      const result = callIpcRaw('projects:prepare-package-review', id);
      if (change === 'account') {
        await assert.rejects(result, /Sign in to Crate/);
      } else {
        const review = await result;
        if (change === 'reading') assert.equal(review.error, 'figma_still_reading');
        else if (change === 'transfer' || change === 'relink' || change === 'page lock') assert.equal(review.error, refusal);
        else assert.equal(review.error, 'package_review_changed');
        assert.equal(review.token, undefined);
      }
      assert.ok(interrupted);
      assert.equal(h.sfi().maps().reviewTokens.has(id), false);
    } finally {
      if (change === 'reading' || change === 'transfer') h.sfi().maps().transferBlocks.delete(id);
      globalThis.__crateSfiDuringIssue = null;
    }
  });
}

test('Figma-only Review tolerates a watcher observation but refuses an edited Included row', async () => {
  const { api, id } = await largePhotoReview();
  const file = path.join(h.TEST_HOME, 'observed.png');
  fs.writeFileSync(file, png('observation', 8));
  const entry = { path: file, source: 'lsof', name: path.basename(file), ext: '.png' };
  let recorded = false;
  const start = api.requests.length;
  globalThis.__crateSfiDuringIssue = () => {
    h.sfi().mutate(id, project => {
      const classification = classifyLiveObservedFile(project, entry, {
        forcePending: true, reason: 'app-file-observed', captureReason: 'app-file-observed', appFamily: 'generic',
      });
      recorded = h.sfi().recordEvidence(project, entry, classification);
    });
  };
  try {
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(recorded);
    assert.ok(review.token, review.error);
    exact(review.files.map(row => row.name), names(api, api.expected(1)), 'unchanged Included files');
    await callIpcRaw('projects:package-review-closed', id, review.token);

    globalThis.__crateSfiDuringIssue = () => {
      h.sfi().mutate(id, project => { project.files[0].name += ' edited'; });
    };
    const changed = await callIpcRaw('projects:prepare-package-review', id);
    assert.equal(changed.error, 'package_review_changed');
    assert.equal(changed.token, undefined);
    assert.equal(h.sfi().maps().reviewTokens.has(id), false);
    assert.equal(api.requests.length, start);
  } finally { globalThis.__crateSfiDuringIssue = null; }
});

test('Figma-only Review compares a file replaced before presentation to the original manifest', async () => {
  const { id } = await largePhotoReview();
  const first = stored(id).files[0].path;
  let replaced = false;
  globalThis.__crateSfiBeforeIssue = () => {
    fs.writeFileSync(first, png('replacement before presentation', 8));
    replaced = true;
  };
  try {
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(replaced);
    assert.equal(review.error, 'package_review_changed');
    assert.equal(review.token, undefined);
    assert.equal(h.sfi().maps().reviewTokens.has(id), false);
  } finally { globalThis.__crateSfiBeforeIssue = null; }
});

test('Figma-only Review rechecks the parent even when all photo bytes stay the same', async () => {
  const { id } = await largePhotoReview();
  const parent = path.dirname(stored(id).files[0].path);
  const mode = fs.statSync(parent).mode & 0o777;
  let changed = false;
  globalThis.__crateSfiDuringIssue = () => {
    fs.chmodSync(parent, mode ^ 0o020);
    changed = true;
  };
  try {
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(changed);
    assert.equal(review.error, 'package_review_changed');
    assert.equal(review.token, undefined);
    assert.equal(h.sfi().maps().reviewTokens.has(id), false);
  } finally {
    globalThis.__crateSfiDuringIssue = null;
    fs.chmodSync(parent, mode);
  }
});

test('Figma-only Review keeps Included photos when a new Needs Review row arrives at issuance', async () => {
  const { api, id } = await largePhotoReview();
  // Temporary directories are deliberately excluded from watcher admissions.
  // This synthetic Needs Review row should never be opened or packaged.
  const pending = '/Users/Example/Designs/observed-during-issue.png';
  const start = api.requests.length;
  globalThis.__crateSfiBeforeIssue = () => {
    h.sfi().mutate(id, project => {
      (project.pendingFiles ||= []).push({ source: 'manual-browse', path: pending, name: path.basename(pending), ext: '.png' });
    });
  };
  try {
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(stored(id).pendingFiles.some(file => file.path === pending));
    assert.ok(review.token, review.error);
    exact(review.files.map(row => row.name), names(api, api.expected(1)), 'only Included photos');
    assert.equal(api.requests.length, start);
    await callIpcRaw('projects:package-review-closed', id, review.token);
  } finally { globalThis.__crateSfiBeforeIssue = null; }
});

test('Figma-only Review bounds concurrent file work and refuses a late replacement', async () => {
  const { id } = await largePhotoReview();
  const files = stored(id).files;
  const paths = new Set(files.map(file => file.path));
  const last = files.at(-1).path;
  const original = fs.promises.lstat;
  let active = 0, peak = 0, started = 0;
  fs.promises.lstat = async function (file, ...args) {
    if (!paths.has(file)) return original.call(this, file, ...args);
    peak = Math.max(peak, ++active);
    try {
      if (++started === paths.size) fs.writeFileSync(last, png('changed during Review', 8));
      return await original.call(this, file, ...args);
    } finally { active--; }
  };
  try {
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.equal(review.token, undefined);
    assert.equal(review.error, 'package_review_changed');
    assert.equal(started, paths.size);
    assert.ok(peak <= 64, 'all photo checks were queued together');
    assert.equal(h.sfi().maps().reviewTokens.has(id), false);
  } finally { fs.promises.lstat = original; }
});

test('Figma-only Review signatures avoid path lookups without bypassing scoped files', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const project = structuredClone(stored(id));
  const { getPackageSelectionInputSignature: signature, getIllustratorScopedProjectView: view,
    getIllustratorActivationScope, normalizeTrackedFilePath } = signatureTools;

  function check(input, reviewed, expectLookups) {
    const expected = signature(input, reviewed, view(input));
    assert.ok(expected);
    const counter = { count: 0 };
    const previous = normalizeTrackedFilePath.realpathCounter;
    normalizeTrackedFilePath.realpathCounter = counter;
    try {
      assert.equal(signature(input, reviewed), expected);
    } finally {
      normalizeTrackedFilePath.realpathCounter = previous;
    }
    assert.equal(counter.count > 0, expectLookups, 'path lookups while computing the signature');
    return expected;
  }

  check(project, false, false);
  const original = check(project, true, false);
  const [first, ...rest] = project.files;
  const withoutFirst = { ...project, files: rest };
  assert.equal(signature(project, true, withoutFirst), signature(withoutFirst, true));
  first.name += ' edited';
  assert.notEqual(check(project, true, false), original);
  check({ ...project, pendingFiles: [first] }, true, true);
  for (const change of [{ source: 'manual-browse' }, { captureEvidence: { appFamily: 'illustrator' } },
    { assetBaselineSourcePath: path.join(h.TEST_HOME, 'missing.ai') }]) {
    check({ ...project, files: [{ ...first, ...change }, ...rest] }, true, true);
  }
  const scope = getIllustratorActivationScope(id);
  const hidden = normalizeTrackedFilePath(first.path);
  const mixed = { ...project, files: [{ ...first, source: 'ai-linked', captureEvidence: { appFamily: 'illustrator' } }, ...rest] };
  for (const paths of [scope.excludedLinkedPaths, scope.baselineDocumentPaths]) {
    assert.equal(paths.has(hidden), false);
    paths.add(hidden);
    try {
      assert.ok(view(project).files.some(file => file.path === first.path), 'Figma owns this photo independently');
      assert.ok(!view(mixed).files.some(file => file.path === first.path), 'Illustrator excluded this link');
      check(project, true, true);
      check(mixed, true, true);
    } finally {
      paths.delete(hidden);
    }
  }
  await checkPackage(id, api, api.expected(1));
});

for (const n of [0, 1]) {
  for (const depth of [false, true]) {
    test(`Completeness timestamp-only ${depth ? 'depth' : 'metadata'} rechecks placements in ${n ? page : full}`, async t => {
      const api = fixture();
      api.timestampOnly = true;
      if (depth) {
        t.after(() => clearRequestState());
        api.intercept = r => r.kind === 'meta' ? 403 : 200;
      }
      const id = await baseline(api, n);
      const start = api.requests.length;
      const [first, second] = api.pages;
      second.images.push(first.images.pop());
      second.refs.push(first.refs.pop());
      api.edit(); // replace, remove and add with the same metadata timestamp
      await hydrate(id);
      const requests = api.requests.slice(start);
      assert.equal(requests[0].kind, depth ? 'depth' : 'meta');
      checkRead(requests, n);
      await checkPackage(id, api, api.expected(n));
    });

    test(`P0 timestamp-only ${depth ? 'depth' : 'metadata'} requires a fresh ${n ? page : full} document`, async t => {
      const api = exportFixture();
      api.timestampOnly = true;
      if (depth) {
        t.after(() => clearRequestState());
        api.intercept = r => r.kind === 'meta' ? 403 : 200;
      }
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const start = api.requests.length;
      const bytes = png('Updated logo', 8);
      api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
      const moved = api.pages[0].images.pop();
      api.pages[1].canvas.children.push(moved);
      // Entire File still sees the moved icon.
      api.render = ids => Object.fromEntries(ids.map(node => [node, `https://cdn.figma.test/${node}.png`]));
      api.advance();
      await hydrate(id);
      assert.equal(api.requests[start].kind, depth ? 'depth' : 'meta');
      assert.ok(api.requests.slice(start).some(r => r.kind === (n ? 'page' : 'full')));
      await checkPackage(id, api, n ? ['41:1'] : ['41:1', '41:2']);
      api.documentVersion = null;
      assert.ok((await preScan(id)).error, 'no document version, no authorization');
      assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
    });
  }
}

test('P0 reconnect during local discovery discards the previous connection’s render checks', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const start = api.requests.length;
  let changedAt;
  reconnectDuringDiscovery(id, () => { changedAt = api.requests.length; });
  await hydrate(id);
  assert.equal(changedAt, start);
  exact(downloads(api.requests.slice(start)), ['41:1', '41:2'], 'new connection reverified both exports');
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('P0 account refresh invalidates both Review and previously verified exports', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  await idle(id);
  const start = api.requests.length;
  h.bumpAccountGeneration();
  await idle(id);
  assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  await hydrate(id);
  exact(downloads(api.requests.slice(start)), ['41:1', '41:2'], 'new account generation reverified both exports');
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('P0 a partial transfer blocks Review and the retry fetches just the failed export', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  api.advance();
  api.intercept = r => r.kind === 'cdn' && r.ref === '41:1' ? 403 : 200;
  assert.ok((await preScan(id)).error);
  await idle(id);
  assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  api.intercept = null;
  const start = api.requests.length;
  await hydrate(id);
  assert.deepEqual(downloads(api.requests.slice(start)), ['41:1']);
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('P0 Scan Now preserves verified bytes but never authorizes Review', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const photo = api.add(1, 'Photo');
  api.advance();
  await hydrate(id);
  assert.equal((await manual(id)).success, true);
  await idle(id);
  assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  const start = api.requests.length;
  await hydrate(id);
  assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
  await checkPackage(id, api, ['41:1', '41:2', photo]);
});

for (const n of [0, 1]) {
  test(`P0 Scan Now defers a new export until Package refreshes the changed version (${n ? page : full})`, async () => {
    const api = exportFixture();
    const icon = api.pages[0].images.pop();
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const start = api.requests.length;
    api.pages[0].images.push(icon);
    api.advance();
    assert.equal((await manual(id)).success, true);
    await idle(id);
    assert.ok(!api.requests.slice(start).some(r => r.kind === 'render' || r.kind === 'cdn'));
    assert.ok(stored(id).files.find(f => f.figmaNodeId === '41:2').figmaBytesDeferred);
    const after = api.requests.length;
    await hydrate(id);
    exact(downloads(api.requests.slice(after)), ['41:1', '41:2'], 'changed revision');
    assert.deepEqual(api.requests.slice(after).filter(r => r.kind === 'render').map(r => r.ids), ['41:1,41:2']);
    const again = api.requests.length;
    await hydrate(id);
    assert.deepEqual(api.requests.slice(again).map(r => r.kind), ['meta']);
    await checkPackage(id, api, ['41:1', '41:2']);
  });
}

// Hold the export response, not the clock. A serial photo-first transfer
// would finish before the request, a render-first one could never drain.
for (const n of [1, 0]) {
  for (const mode of ['fresh', 'restart', 'bulk edit']) {
    test(`mixed Package overlaps photos and exports: ${n ? page : full} ${mode}`, async () => {
      const api = exportFixture();
      const addPhotos = count => {
        for (let i = 0; i < count; i++) api.add(1, 'Placed ' + i);
      };
      if (mode !== 'bulk edit') addPhotos(8);
      const id = await create(api, n);
      await include(id);
      await idle(id);
      if (mode === 'bulk edit') {
        addPhotos(51);
        api.advance();
      } else if (mode === 'restart') {
        restart();
        clearDeferredLinks();
      }
      const photos = api.expected();
      const start = api.requests.length;
      const render = gate();
      let rendering = false, completed = 0, active = 0, peak = 0, overlap = 0;
      api.intercept = async request => {
        if (request.kind === 'render') {
          rendering = true;
          await render.promise;
          rendering = false;
        } else if (request.kind === 'cdn') {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setImmediate(resolve));
          active--;
          if (photos.includes(request.ref)) {
            completed++;
            if (rendering) overlap++;
          }
        }
        return 200;
      };
      const scan = preScan(id);
      try {
        await waitFor(() => rendering, 'the export lookup never started');
        await waitFor(() => completed === photos.length, 'ready photos waited for the export links');
        assert.equal(overlap, photos.length, 'photos drained before the export lookup');
        exact(downloads(api.requests.slice(start)), photos, 'only placed photos while Figma renders');
        assert.ok(h.sfi().maps().transferBlocks.has(id));
      } finally {
        render.release();
        await scan;
        await idle(id);
      }
      assert.equal((await scan).error, undefined);
      const requests = api.requests.slice(start);
      assert.ok(peak <= 4);
      assert.deepEqual(requests.filter(r => r.kind === 'render').map(r => r.renderVersion), [String(api.snapshot().version)]);
      assert.equal(requests.filter(r => r.kind === 'images').length, mode === 'fresh' ? 0 : 1);
      const expected = [...photos, '41:1', '41:2'];
      exact(downloads(requests), expected, 'each download once');
      await checkPackage(id, api, expected);
      const again = api.requests.length;
      await hydrate(id);
      assert.deepEqual(api.requests.slice(again).map(r => r.kind), ['meta']);
    });
  }
}

// Wait through the trailing progress update, including a possible idle.
async function settledProgress(id, from) {
  await waitFor(() => !progressPending(id), 'progress timer did not settle');
  return h.rendererMessages.slice(from)
    .filter(m => m.channel === 'figma:scan-progress' && m.data.projectId === id)
    .map(m => m.data);
}

test('mixed Package restores a running Scan Now without replaying a superseded link count', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const from = h.rendererMessages.length;
  const hold = holdMap(api);
  const scan = manual(id);
  try {
    await waitFor(() => !api.intercept, 'manual image map did not start');
    assert.equal((await settledProgress(id, from)).at(-1)?.phase, 'links');
    const start = api.requests.length;
    await hydrate(id);
    assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
    const last = (await settledProgress(id, from)).at(-1);
    assert.equal(last.phase, 'reading', 'still awaiting the map but the count is no longer authoritative');
    assert.equal(last.current, null);
  } finally {
    hold.release();
    await scan;
  }
  await idle(id);
  assert.equal((await settledProgress(id, from)).at(-1)?.phase, 'idle');
});

test('mixed Package shows the new photo during inline import and clears after retrieval', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const ref = api.add(1, 'New photo');
  api.advance();
  const hold = gate();
  const start = api.requests.length;
  const from = h.rendererMessages.length;
  api.intercept = request => request.kind === 'cdn' && request.ref === ref ? hold.promise : 200;
  const scan = preScan(id);
  try {
    await waitFor(() => downloads(api.requests.slice(start)).includes(ref), 'new photo did not start');
    const last = (await settledProgress(id, from)).at(-1);
    assert.equal(last?.phase, 'importing');
    assert.equal(last.current, 0);
    assert.equal(last.total, 1);
  } finally {
    hold.release();
    await scan;
  }
  assert.equal((await scan).error, undefined);
  assert.equal((await settledProgress(id, from)).at(-1)?.phase, 'idle');
  exact(downloads(api.requests.slice(start)), [ref], 'only the new photo was requested');
  await checkPackage(id, api, api.expected(1));
});

test('mixed Package keeps the progress line when a slow metadata check returns 429', async t => {
  t.after(() => { elapsed += 31000; clearRequestState(); });
  const api = fixture();
  const id = await baseline(api, 1);
  await settledProgress(id, 0);
  elapsed += 1100;
  const from = h.rendererMessages.length;
  api.intercept = request => {
    if (request.kind !== 'meta') return 200;
    elapsed += 1200; // the prior reading message is outside the throttle window
    return 429;
  };
  assert.ok((await preScan(id)).error);
  await idle(id);
  const progress = await settledProgress(id, from);
  assert.deepEqual(progress.map(p => p.phase), ['reading', 'waiting']);
  assert.ok(progress.at(-1).retryAt > Date.now());
});

test('mixed Package reports progress and refuses Review while exports are pending', async () => {
  const api = exportFixture();
  const photo = api.add(1, 'Placed');
  const id = await create(api, 1);
  await include(id);
  await idle(id);
  const render = gate();
  const lastPng = gate();
  const start = api.requests.length;
  const messages = h.rendererMessages.length;
  api.intercept = async request => {
    if (request.kind === 'meta') elapsed += 11000; // exhaust the first wait slice
    if (request.kind === 'render') await render.promise;
    if (request.kind === 'cdn' && request.ref === '41:2') await lastPng.promise;
    return 200;
  };
  try {
    const first = await preScan(id);
    assert.equal(first.figmaImport?.outcome, 'running');
    assert.equal(first.figmaImport.total, 3);
    await waitFor(() => h.rendererMessages.slice(messages).some(m =>
      m.channel === 'figma:scan-progress' && m.data.phase === 'exporting' &&
      m.data.current === 1 && m.data.total === 3), 'finished photo did not count during the render');
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.equal(review.token, undefined);
    assert.ok(review.error);
    exact(downloads(api.requests.slice(start)), [photo], 'only the photo is available');
    render.release();
    await waitFor(() => h.rendererMessages.slice(messages).some(m =>
      m.channel === 'figma:scan-progress' && m.data.phase === 'transferring' &&
      m.data.current === 2 && m.data.total === 3), 'the last PNG is still pending');
    assert.equal(h.rendererMessages.slice(messages).some(m =>
      m.channel === 'figma:scan-progress' && m.data.current === 3), false);
  } finally {
    render.release();
    lastPng.release();
    await idle(id);
    api.intercept = null;
  }
  await checkPackage(id, api, [photo, '41:1', '41:2']);
});

test('mixed Package retries only the failed photo when both exports are verified', async () => {
  const api = exportFixture();
  const photo = api.add(1, 'Placed');
  const id = await create(api, 1);
  await include(id);
  api.intercept = r => r.kind === 'cdn' && r.ref === photo ? 403 : 200;
  assert.ok((await preScan(id)).error);
  await idle(id);
  assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
  const again = api.requests.length;
  api.intercept = null;
  await hydrate(id);
  assert.deepEqual(api.requests.slice(again).map(r => r.kind), ['meta', 'cdn']);
  await checkPackage(id, api, [photo, '41:1', '41:2']);
});

// Expiry in the first batch must not race a rejected token or a cooldown
// from the render lookup. The render rows are beyond that batch.
for (const code of [200, 401, 429]) {
  test(`mixed Package serializes an expired photo with render status ${code}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    for (let i = 0; i < 26; i++) api.add(1, 'Placed ' + i);
    const id = await create(api, 1);
    await include(id);
    await idle(id);
    const start = api.requests.length;
    const messages = h.rendererMessages.length;
    const render = gate();
    let rendering = false, expired = false, earlyRefresh = false;
    api.intercept = async request => {
      if (request.kind === 'render') {
        rendering = true;
        await render.promise;
        rendering = false;
        return code;
      }
      if (request.kind === 'images' && rendering) earlyRefresh = true;
      if (request.kind === 'cdn' && !expired) {
        expired = true;
        return 403;
      }
      return 200;
    };
    const scan = preScan(id);
    try {
      await waitFor(() => rendering && expired, 'the photo did not expire during the render');
      await waitFor(() => downloads(api.requests.slice(start)).length >= 25, 'the photo batch stalled');
    } finally {
      render.release();
    }
    const result = await scan;
    await idle(id);
    const requests = api.requests.slice(start);
    assert.equal(earlyRefresh, false);
    assert.equal(requests.filter(r => r.kind === 'images').length, code === 200 ? 1 : 0);
    assert.equal(requests.filter(r => r.kind === 'render').length, 1);
    if (code === 200) {
      assert.equal(result.error, undefined);
      assert.equal(downloads(requests).length, 29);
    } else {
      assert.match(result.error, /could not securely retrieve/i);
      assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
      if (code === 429) {
        const last = (await settledProgress(id, messages)).at(-1);
        assert.equal(last?.phase, 'waiting', 'cooldown must survive transfer cleanup');
        assert.ok(last.retryAt > Date.now());
        elapsed += 31000;
      }
      api.intercept = null;
      await hydrate(id);
    }
    await checkPackage(id, api, [...api.expected(), '41:1', '41:2']);
  });
}

for (const n of [1, 0]) {
  test(`mixed Package reports an export 401 between photo batches: ${n ? page : full}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    for (let i = 0; i < 26; i++) api.add(1, 'Placed ' + i);
    const id = await create(api, n);
    await include(id);
    await idle(id);
    const start = api.requests.length;
    const messages = h.rendererMessages.length;

    // Hold the parser's real rejection until the first batch writes. Rejecting
    // synchronously there queues the 401 handler before the flush await resumes.
    const ready = gate();
    const lookup = Promise.withResolvers();
    let rejection;
    api.intercept = async request => {
      if (request.kind === 'render') return 401;
      if (request.kind === 'cdn') await ready.promise;
      return 200;
    };
    const refresh = FigmaParser.prototype.refreshFigmaAssetUrls;
    t.mock.method(FigmaParser.prototype, 'refreshFigmaAssetUrls', function (...args) {
      refresh.apply(this, args).then(lookup.resolve, error => {
        rejection = error;
        elapsed += 1000; // Make the first batch due for a store write.
      }).finally(ready.release);
      return lookup.promise;
    }, { times: 1 });
    const store = projectStore();
    const method = h.SFI_BACKEND === 'sqlite' ? 'upsertProject' : 'set';
    const write = store[method];
    const observer = t.mock.method(store, method, function (...args) {
      const result = write.apply(this, args);
      const row = method === 'upsertProject' ? args[0] : args[0] === 'projects' && args[1].find(p => p.id === id);
      if (row?.id === id && row.files.filter(f => f.source === 'figma-auto' && f.path).length === 25) {
        lookup.reject(rejection);
      }
      return result;
    });
    let result;
    try {
      result = await preScan(id);
    } finally {
      observer.mock.restore();
      ready.release();
      lookup.resolve({}); // Release the wait if the expected write never happened.
      api.intercept = null;
      await idle(id);
    }
    assert.equal(rejection?._crateFigmaApiStatus, 401);
    assert.equal(downloads(api.requests.slice(start)).length, 25, 'the second batch must not start');
    assert.equal(h.rendererMessages.slice(messages).filter(m => m.channel === 'figma:auth-error').length, 1);
    assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
    assert.notEqual(result.figmaImport?.outcome, 'stopped');
    assert.match(result.error, /could not securely retrieve/i);
    await hydrate(id);
    const refs = [...api.expected(), '41:1', '41:2'];
    exact(downloads(api.requests.slice(start)), refs, 'retry reuses the first batch');
    await checkPackage(id, api, refs);
  });
}

for (const change of ['pause', 'account', 'relink', 'edit', 'exclude']) {
  test(`mixed Package during overlapping requests: ${change}`, async () => {
    const api = exportFixture();
    const photo = api.add(1, 'Placed');
    const id = await create(api, 1);
    await include(id);
    await idle(id);
    const start = api.requests.length;
    const hold = gate();
    const signals = [];
    api.intercept = async (request, options) => {
      if (request.kind === 'render' || (request.kind === 'cdn' && request.ref === photo)) {
        signals.push(options.signal);
        await hold.promise;
      }
      return 200;
    };
    const scan = preScan(id);
    try {
      await waitFor(() => signals.length === 2, 'both transfers must start');
      if (change === 'pause') await callIpcRaw('projects:pause', id);
      if (change === 'account') h.bumpAccountGeneration();
      if (change === 'relink') await setLink(id, 2);
      if (change === 'edit') {
        api.advance();
        scheduler.resetBudget();
        scheduler.fire();
        await waitFor(() => !scheduler.entry(id)?.running, 'the edit check did not finish');
      }
      if (change === 'exclude') {
        const icon = stored(id).files.find(f => f.figmaNodeId === '41:2');
        await callIpc('projects:remove-file', id, icon.fileId);
      } else {
        assert.ok(signals.every(signal => signal.aborted), 'both requests must be cancelled');
      }
    } finally {
      hold.release();
      if (change === 'account') await assert.rejects(scan, /Sign in to Crate/);
      else await scan;
      await idle(id);
    }
    api.intercept = null;
    if (change === 'exclude') {
      await checkPackage(id, api, [photo, '41:1']);
    } else {
      exact(downloads(api.requests.slice(start)), [photo], 'no export after cancellation');
      assert.ok(stored(id).files.every(file => file.source !== 'figma-auto' || !file.path));
      if (change !== 'relink') assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
    }
  });
}

// One signed URL per render request. Only the response bytes can be
// packaged. The first Package click must exhaust the usual CDN retries.
async function interruptExport(api, id, { reset = false, betweenPolls = false } = {}) {
  let generation = 0;
  const render = api.render;
  api.render = ids => {
    generation++;
    return Object.fromEntries(Object.entries(render(ids)).map(([node, url]) =>
      [node, url + '?synthetic-export=' + generation]));
  };
  const start = api.requests.length;
  api.intercept = r => {
    if (betweenPolls && r.kind === 'meta') elapsed += 11000;
    if (r.kind !== 'cdn' || r.ref !== '41:1') return 200;
    if (reset) throw Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' });
    return 503;
  };
  const failure = await preScan(id);
  await idle(id);
  api.intercept = null;
  if (betweenPolls) assert.equal(failure.figmaImport?.outcome, 'running');
  else assert.match(failure.error, /could not securely retrieve/i);
  assert.equal(downloads(api.requests.slice(start)).filter(ref => ref === '41:1').length, 3);
  assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
  assert.doesNotMatch(JSON.stringify([failure, stored(id), h.rendererMessages]), /synthetic-export=/);
}

for (const n of [1, 0]) {
  test(`Package recovery resumes only the interrupted PNG after a live check: ${n ? page : full}`, async () => {
    const api = exportFixture();
    const photo = api.add(1, 'Placed');
    const id = await create(api, n);
    await include(id);
    await interruptExport(api, id, { reset: !n });
    const start = api.requests.length;
    await hydrate(id);
    const retry = api.requests.slice(start);
    assert.deepEqual(retry.map(r => r.kind), ['meta', 'cdn']);
    assert.deepEqual(downloads(retry), ['41:1']);
    await checkPackage(id, api, [photo, '41:1', '41:2']);
    assert.doesNotMatch(JSON.stringify([stored(id), h.rendererMessages]), /synthetic-export=/);
  });
}

for (const change of ['expired', 'edit', 'same version edit', 'account', 'reconnect', 'scope', 'failed check', 'exclude', 'between polls']) {
  test(`Package recovery discards the interrupted PNG: ${change}`, async () => {
    const api = exportFixture();
    const id = await create(api, 1);
    await include(id);
    await interruptExport(api, id, { betweenPolls: change === 'between polls' });
    if (change === 'expired') elapsed += 61000;
    if (change === 'edit') {
      api.advance();
      const bytes = png('Changed logo', 8);
      api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
    }
    if (change === 'same version edit') {
      api.advance();
      api.rewind(); // Same version number, later modification time.
    }
    if (change === 'account') h.bumpAccountGeneration();
    if (change === 'reconnect') reconnectDuringDiscovery(id, () => {});
    if (change === 'scope') {
      await setLink(id, 0);
      await idle(id);
    }
    if (change === 'failed check') {
      const before = api.requests.length;
      api.intercept = () => 500;
      assert.ok((await preScan(id)).error);
      assert.deepEqual(downloads(api.requests.slice(before)), [], 'no transfer without fresh access');
      api.intercept = null;
    }
    if (change === 'exclude') {
      const icon = stored(id).files.find(f => f.figmaNodeId === '41:2');
      await callIpc('projects:remove-file', id, icon.fileId);
    }
    const start = api.requests.length;
    await hydrate(id);
    const requests = api.requests.slice(start);
    const lookup = requests.findIndex(r => r.kind === 'render' && r.ids.split(',').includes('41:1'));
    assert.ok(lookup >= 0 && lookup < requests.findIndex(r => r.ref === '41:1'), 'fresh render before CDN');
    await checkPackage(id, api, change === 'exclude' ? ['41:1'] : ['41:1', '41:2']);
  });
}

test('Package recovery replaces a rejected retry URL with one freshly pinned render', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await interruptExport(api, id);
  const start = api.requests.length;
  let rejected = false;
  api.intercept = r => {
    if (r.kind === 'cdn' && !rejected) {
      rejected = true;
      return 403;
    }
    return 200;
  };
  await hydrate(id);
  const retry = api.requests.slice(start);
  assert.deepEqual(retry.map(r => r.kind), ['meta', 'cdn', 'render', 'cdn']);
  assert.equal(retry[2].ids, '41:1');
  assert.equal(retry[2].renderVersion, String(api.snapshot().version));
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('Package recovery never carries the same interrupted PNG into a third click', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await interruptExport(api, id);
  const start = api.requests.length;
  api.intercept = r => r.kind === 'cdn' ? 503 : 200;
  assert.match((await preScan(id)).error, /could not securely retrieve/i);
  assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta', 'cdn', 'cdn', 'cdn']);
  assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
  api.intercept = null;
  const final = api.requests.length;
  await hydrate(id);
  assert.deepEqual(api.requests.slice(final).map(r => r.kind), ['meta', 'render', 'cdn']);
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('P0 a changed mixed page refreshes only included exports and never falls back to stale bytes', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const [logo, icon] = ['41:1', '41:2'].map(node => stored(id).files.find(f => f.figmaNodeId === node));
  await callIpc('projects:remove-file', id, icon.fileId);
  const photo = api.add(1, 'Photo');
  const bytes = png('Revised mixed page logo', 8);
  api.pages[0].images[0].name = 'New Logo';
  api.assets.set(logo.figmaNodeId, { name: 'New Logo', bytes, hash: sha(bytes) });
  api.advance();
  const start = api.requests.length;
  api.intercept = request => request.kind === 'cdn' && request.ref === logo.figmaNodeId ? 403 : 200;
  const failure = await preScan(id);
  assert.ok(failure.error);
  assert.equal(sha(fs.readFileSync(logo.path)), sha(png('Logo', 8)), 'failed refresh preserves last good file');
  const review = await callIpcRaw('projects:prepare-package-review', id);
  assert.ok(review.error && !review.token);
  api.intercept = null;
  await hydrate(id);
  await idle(id);
  assert.ok(stored(id).excludedAssetKeys.includes(icon.fileId));
  assert.ok(!fs.existsSync(logo.path), 'unreferenced prior artwork was cleaned up');
  const renders = api.requests.slice(start).filter(r => r.kind === 'render');
  assert.deepEqual(renders.map(r => r.ids), ['41:1', '41:1']);
  assert.ok(renders.every(r => r.renderVersion === String(r.version)));
  assert.doesNotMatch(JSON.stringify(stored(id)), /cdn\.figma\.test|renderCheck|renderUrl/);
  await checkPackage(id, api, [logo.figmaNodeId, photo]);
});

test('P0 a legacy path exclusion made during a render refresh survives the download', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const logo = project => project.files.find(f => f.figmaAssetIdentity === '41:1');
  h.sfi().mutate(id, project => {
    delete logo(project).fileId;
    delete logo(project).figmaNodeId;
  });
  const oldPath = logo(stored(id)).path;
  const bytes = png('Revised Logo', 8);
  api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
  api.advance();
  api.intercept = async request => {
    if (request.kind === 'cdn' && request.ref === '41:1') {
      await callIpc('projects:remove-file', id, oldPath);
    }
  };
  await hydrate(id);
  await idle(id);
  const project = stored(id);
  assert.ok(project.excludedAssetKeys.includes(logo(project).path));
  await checkPackage(id, api, ['41:2']);
});

test('P0 missing or inconsistent document versions cannot authorize cached artwork', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const photo = api.add(1, 'Photo');
  api.advance();
  const start = api.requests.length;
  for (const version of [null, 'other']) {
    api.documentVersion = version;
    assert.ok((await preScan(id)).error);
    assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  }
  assert.equal(api.requests.slice(start).some(r => r.kind === 'render'), false);
  delete api.documentVersion;
  await hydrate(id);
  await checkPackage(id, api, ['41:1', '41:2', photo]);
});

test('P0 a cache change while a sibling render downloads cannot be committed as verified', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  await idle(id);
  const original = stored(id).files.find(f => f.figmaNodeId === '41:1');
  const bytes = png('Revised Logo', 8);
  api.assets.set('41:1', { name: 'Logo', bytes, hash: sha(bytes) });
  api.advance();
  const dir = cache(id);
  const before = new Set(fs.readdirSync(dir));
  let replaced = false;
  api.intercept = async request => {
    if (request.kind !== 'cdn' || request.ref !== '41:2') return;
    const next = () => fs.readdirSync(dir).find(name => name.endsWith('.png') && !before.has(name));
    await waitFor(() => !!next(), 'first render did not reach the cache');
    fs.writeFileSync(path.join(dir, next()), png('Unverified', 16));
    replaced = true;
  };
  const failure = await preScan(id);
  assert.ok(replaced && failure.error);
  assert.equal(stored(id).files.find(f => f.figmaNodeId === '41:1').path, original.path);
  assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  api.intercept = null;
  await hydrate(id);
  await checkPackage(id, api, ['41:1', '41:2']);
});

test('P0 an edited cache file cannot be substituted after the render has been checked', async () => {
  const api = exportFixture();
  const id = await create(api, 1);
  await include(id);
  await hydrate(id);
  const review = await callIpcRaw('projects:prepare-package-review', id);
  assert.ok(review.token);
  const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'package-'));
  try {
    const row = stored(id).files.find(f => f.figmaNodeId === '41:1');
    fs.writeFileSync(row.path, png('Unverified', 16));
    const result = await callIpcRaw('projects:package', id, output, review.token);
    assert.ok(result.error && !result.success);
    assert.deepEqual(fs.readdirSync(output), []);
    assert.ok(!(await callIpcRaw('projects:prepare-package-review', id)).token);
  } finally {
    await callIpcRaw('projects:package-review-closed', id, review.token);
    fs.rmSync(output, { recursive: true, force: true });
  }
});

for (const downloaded of [false, true]) {
  test(`P0 Current Page excludes moved artwork beside a new photo (${downloaded ? 'cached' : 'deferred'})`, async () => {
    const api = exportFixture();
    const id = await create(api, 1);
    await include(id);
    if (downloaded) await hydrate(id);
    const before = api.requests.length;
    const logo = api.pages[0].images.shift();
    api.pages[1].canvas.children.push(logo);
    // Figma can still render this ID, but only on the other page.
    api.render = ids => Object.fromEntries(ids.map(node => [node, `https://cdn.figma.test/${node}.png`]));
    const photo = api.add(1, 'Photo');
    api.advance();
    if (downloaded) {
      assert.equal((await manual(id)).success, true);
      await idle(id);
      // Simulate a cold Package scan with only the saved manifest.
      forgetSummaries(id);
    }
    const start = api.requests.length;
    await hydrate(id);
    if (downloaded) assert.ok(api.requests.slice(start).some(r => r.kind === 'page'));
    await checkPackage(id, api, ['41:2', photo]);
    assert.ok(!api.requests.slice(before).some(r => r.kind === 'render' && r.ids.split(',').includes(logo.id)));
    assert.ok(!downloads(api.requests.slice(before)).includes(logo.id));
    checkScope(id, 1, api);
  });
}

for (const n of [0, 1]) {
  test(`P0 ${n ? page : full} refreshes edited artwork under the same node ID`, async () => {
    const api = exportFixture();
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const logo = api.pages[0].images[0];
    const original = stored(id).files.find(f => f.figmaNodeId === logo.id);
    const start = api.requests.length;
    const bytes = png('New artwork', 8);
    if (n) logo.name = 'UpdatedLogo';
    api.assets.set(logo.id, { name: logo.name, bytes, hash: sha(bytes) });
    api.advance();
    if (n) {
      assert.equal((await manual(id)).success, true);
      await idle(id);
    }
    await hydrate(id);
    await idle(id);
    inventory(id, api, ['41:1', '41:2'], { n });
    const updated = stored(id).files.find(f => f.figmaNodeId === logo.id);
    assert.equal(updated.fileId, original.fileId);
    const renders = api.requests.slice(start).filter(r => r.kind === 'render');
    assert.ok(renders.length > 0 && renders.every(r => r.renderVersion === String(r.version)));
    const count = downloads(api.requests).length;
    await hydrate(id);
    assert.equal(downloads(api.requests).length, count, 'unchanged revision reused verified artwork');
    await checkPackage(id, api, ['41:1', '41:2']);
  });

  test(`B1 ${n ? page : full} keeps exports when fills take over and retires confirmed removals`, async () => {
    const api = exportFixture();
    const exports = ['41:1', '41:2'];
    const id = await create(api, n);
    const renders = () => api.requests.filter(r => r.kind === 'render').map(r => r.ids);
    assert.deepEqual(renders(), [], 'discovery requires no render request');
    inventory(id, api, exports, { deferred: true, n });
    await include(id);
    await hydrate(id);
    inventory(id, api, exports, { n });
    const paths = stored(id).files.map(row => row.path);
    const rendered = renders();
    assert.deepEqual(rendered, [exports.join(',')]);

    // Scan Now sees the new fill and both exports without rendering.
    const photo = api.add(1, 'Photo');
    api.advance();
    assert.equal((await manual(id)).success, true);
    await idle(id);
    inventory(id, api, [...exports, photo], { n });
    assert.deepEqual(renders(), rendered, 'ordinary fill scans still skip the render endpoint');
    const stale = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(stale.error && !stale.token, 'direct Review cannot authorize an older revision');
    await hydrate(id);
    await checkPackage(id, api, [...exports, photo]);
    await callIpc('projects:start-watching', id);
    await idle(id);

    // Pre-package must still retire a removed fill while checking known exports.
    const second = api.add(1, 'Second photo');
    api.advance();
    await hydrate(id);
    await idle(id);
    inventory(id, api, [...exports, photo, second], { n });
    assert.equal(api.remove(1), second);
    await hydrate(id);
    await idle(id);
    inventory(id, api, [...exports, photo], { n });
    exact(await reviewNames(id), names(api, [...exports, photo]), 'review after fill removal');
    assert.deepEqual(renders().slice(rendered.length), Array(3).fill(exports.join(',')), 'one render batch per changed revision');
    exact(downloads(api.requests), [...exports, photo, ...exports, second, ...exports, ...exports], 'only renders refreshed');
    for (const file of paths) assert.ok(fs.existsSync(file), 'original render cache file survived');

    // Removing the last fill still needs no new render during Scan Now.
    assert.equal(api.remove(1), photo);
    assert.equal((await manual(id)).success, true);
    await idle(id);
    assert.equal(renders().length, rendered.length + 3);
    inventory(id, api, exports, { n });
    for (const remaining of [['41:1'], []]) {
      api.pages[0].images.pop();
      api.advance();
      await hydrate(id);
      await idle(id);
      inventory(id, api, remaining, { n });
    }
    assert.deepEqual(renders().slice(rendered.length + 3), ['41:1']);
    checkScope(id, n, api);
  });

  test(`${n ? page : full} retires only after a complete fresh read, including the last image`, { timeout: 30000 }, async () => {
    const api = fixture();
    const id = await baseline(api, n);
    const initial = api.expected(n);
    await poll(id, api);
    await hydrate(id); // stored complete manifest
    inventory(id, api, initial, { n });
    api.remove(1);
    // The background scheduler reports the change and lets the user read
    // it. No rows can retire from the version check alone.
    const pollAt = api.requests.length;
    scheduler.resetBudget();
    scheduler.fire();
    await waitFor(() => !scheduler.entry(id).running, 'version check did not settle');
    assert.deepEqual(api.requests.slice(pollAt).map(r => r.kind), ['meta']);
    inventory(id, api, initial, { n });
    for (const code of [503, 429]) {
      api.intercept = r => r.kind === (n ? 'page' : 'full') ? code : null;
      const failed = await manual(id);
      api.intercept = null;
      await idle(id);
      assert.equal(await status(id), 'blocked');
      inventory(id, api, initial, { n });
      if (code === 429) {
        assert.equal(failed.rateLimited, true);
        elapsed += 31000;
      }
    }

    // Figma returned a map, but one of the remaining fills is missing.
    api.omitted = api.pages[0].refs[0];
    await manual(id);
    await idle(id);
    assert.equal(stored(id).figmaSession.trackedFiles[0].assetFetchStatus, 'failed');
    inventory(id, api, initial, { n });
    api.omitted = null;
    const reusedAt = api.requests.length;
    await hydrate(id); // fresh image map, reused document
    assert.deepEqual(api.requests.slice(reusedAt).map(r => r.kind), ['meta', 'images']);
    inventory(id, api, initial, { n });

    // Even a successful document fallback after a failed version lookup
    // is insufficient to discard assets.
    api.intercept = r => r.kind === 'meta' ? 503 : null;
    const fallbackAt = api.requests.length;
    await manual(id);
    api.intercept = null;
    await idle(id);
    checkRead(api.requests.slice(fallbackAt), n);
    inventory(id, api, initial, { n });

    const store = stateStore();
    for (const method of ['getFigmaScanState', 'putFigmaScanState']) {
      api.advance();
      const original = store[method];
      let hits = 0;
      try {
        store[method] = () => { hits++; throw new Error('Synthetic scan-state failure'); };
        await manual(id);
        await idle(id);
      } finally {
        store[method] = original;
      }
      assert.ok(hits > 0, method);
      inventory(id, api, initial, { n });
    }

    api.add(1, 'New campaign image');
    api.advance();
    api.intercept = r => r.kind === 'cdn' ? 503 : null;
    assert.match((await preScan(id)).error, /could not securely retrieve all Figma assets/i);
    api.intercept = null;
    await idle(id);
    inventory(id, api, initial, { n });

    api.advance();
    const freshAt = api.requests.length;
    await hydrate(id);
    await idle(id);
    checkRead(api.requests.slice(freshAt), n);
    inventory(id, api, api.expected(n), { n });

    // Pure deletion, with zero new or relabelled rows, still updates the UI.
    api.clear(n);
    const messages = h.rendererMessages.length;
    const start = api.requests.length;
    const empty = await manual(id);
    await idle(id);
    assert.equal(empty.success, true);
    const completed = h.rendererMessages.slice(messages).find(m =>
      m.channel === 'figma:scan-complete' && m.data.projectId === id);
    assert.equal(completed?.data.addedCount, 0);
    assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta', n ? 'page' : 'full']);
    checkScope(id, n, api);
    inventory(id, api, [], { n });
    await waitFor(() => h.rendererMessages.slice(messages).some(m =>
      m.channel === 'files:updated' && m.data.projectId === id && m.data.counts.files === 0),
    'retirement did not reach the renderer');
  });
}

test('B1 a fill in one file only protects skipped exports in that file', async () => {
  const a = exportFixture();
  const b = exportFixture();
  const other = 'DesignSuite33';
  const id = await create(a, 0);
  await include(id);
  await hydrate(id);
  // Same node IDs in two tracked files. Only A switches to the fill path.
  h.sfi().mutate(id, project => {
    project.figmaTrackedFiles.push({ key: other });
    delete project.figmaSession; // rebuild the session from both locators
  });
  h.setFetchHandler((url, options) => String(url).includes(other)
    ? b.fetch(String(url).replace(other, key), options) : a.fetch(url, options));
  const keys = () => stored(id).files.map(row => row.figmaAssetDedupKey);
  assert.equal((await manual(id)).success, true);
  await idle(id);
  const both = [`${key}:41:1`, `${key}:41:2`, `${other}:41:1`, `${other}:41:2`];
  exact(keys(), both, 'two export inventories');
  const photo = a.add(1, 'Only in A');
  a.advance();
  b.pages[0].images.pop();
  b.advance();
  assert.equal((await manual(id)).success, true);
  await idle(id);
  exact(keys(), [...both.slice(0, 3), `${key}:${photo}`], 'only B lost its icon');
});

test('B1 key-only or conflicting legacy identities cannot authorize retirement', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const legacy = api.remove(1);
  const conflict = api.remove(1);
  const typed = api.remove(1);
  h.sfi().mutate(id, project => {
    for (const row of project.files) {
      const ref = row.figmaAssetIdentity;
      if (![legacy, conflict, typed].includes(ref)) continue;
      row.figmaAssetKey = row.figmaAssetDedupKey; // legacy composite key
      delete row.figmaAssetIdentity;
      delete row.figmaAssetDedupKey;
      delete row.figmaImageRef;
      delete row.figmaNodeId;
      if (ref === conflict) row.figmaImageRef = 'different-ref';
      if (ref === typed) row.imageRef = ref;
    }
  });
  for (const empty of [false, true]) {
    if (empty) api.clear(1);
    assert.equal((await manual(id)).success, true);
    await idle(id);
    const rows = stored(id).files;
    exact(rows.map(row => row.name), names(api, [...api.expected(1), legacy, conflict]), 'unclassified rows survive');
    for (const ref of [legacy, conflict]) {
      const row = rows.find(file => file.figmaAssetKey === `${key}:${ref}`);
      assert.equal(sha(fs.readFileSync(row.path)), api.assets.get(ref).hash);
    }
  }
});

test('B1 a matching key outside figma-auto cannot satisfy the persisted inventory guard', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const before = api.expected(1);
  api.remove(1);
  // Ingestion sees the dedup key, but this scan has no Figma row for it.
  const setSource = source => h.sfi().mutate(id, project => {
    project.files.find(row => row.figmaAssetIdentity === before[0]).source = source;
  });
  setSource('manual');
  assert.equal((await manual(id)).success, true);
  await idle(id);
  exact(stored(id).files.map(row => row.figmaAssetIdentity), before, 'missing Figma row blocks retirement');
  setSource('figma-auto');
  inventory(id, api, before, { n: 1 });
  api.advance();
  assert.equal((await manual(id)).success, true);
  await idle(id);
  inventory(id, api, api.expected(1), { n: 1 });
});

test('a truncated or contradictory scan cannot authorize a deletion', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const initial = api.expected(1);
  api.remove(1);
  // Fault-inject just the completion report. The real reader, image map,
  // decisions and version fences still run for every attempted scan.
  const scan = FigmaParser.prototype.autoTrackScan;
  try {
    for (const damage of [
      result => { result.truncated = true; },
      result => { result.scopeEntries[0].capped = true; },
      result => { result.partial = true; },
      result => { result.files = []; },
      result => { result.errors.push('Incomplete document'); },
      result => { result.scopeEntries[0].lockedPageId = '1:2'; },
    ]) {
      api.advance();
      let reached = false;
      FigmaParser.prototype.autoTrackScan = async function (...args) {
        const result = await scan.apply(this, args);
        damage(result);
        reached = true;
        return result;
      };
      await manual(id);
      await idle(id);
      assert.equal(reached, true);
      inventory(id, api, initial, { n: 1 });
    }
  } finally {
    FigmaParser.prototype.autoTrackScan = scan;
  }
});

function markProvisional(id) {
  h.sfi().mutate(id, project => {
    delete project.figmaAssetBaselineEstablishedAt;
    project.figmaAssetBaselinePendingAt = Date.now();
    project.figmaFirstImportPendingAt = Date.now();
    project.figmaUnfinishedImportFileKeys = [key];
  });
  assert.equal(h.sfi().classify(id), 'incomplete');
}

for (const via of ['pre-package', 'staged']) {
  test(`${via} retirement write failure preserves the previous inventory and forces a fresh package retry`, async () => {
    const api = fixture();
    const id = await baseline(api, 0);
    const initial = api.expected();
    if (via === 'staged') markProvisional(id);
    const deleted = api.remove(1);
    const store = projectStore();
    const method = h.SFI_BACKEND === 'sqlite' ? 'upsertProject' : 'set';
    const write = store[method];
    let failed = false;
    try {
      store[method] = function (...args) {
        const row = method === 'upsertProject' ? args[0] : args[0] === 'projects' && args[1].find(p => p.id === id);
        if (row?.id === id && !row.files.some(file => file.figmaAssetIdentity === deleted)) {
          failed = true;
          throw new Error('Synthetic project write failure');
        }
        return write.apply(this, args);
      };
      if (via === 'staged') {
        await manual(id);
        await idle(id);
        assert.ok(h.sfi().maps().transferBlocks.has(id));
      } else {
        assert.match((await preScan(id)).error, /could not securely retrieve all Figma assets/i);
      }
    } finally {
      store[method] = write;
    }
    assert.equal(failed, true, 'the project write was reached');
    await idle(id);
    inventory(id, api, initial);
    const start = api.requests.length;
    await hydrate(id);
    await idle(id);
    checkRead(api.requests.slice(start), 0);
    inventory(id, api, api.expected());
  });
}

test('page retirement covers pending rows and preserves foreign labels, sources, keys and cache references', async () => {
  const api = fixture();
  const { id: other } = await callIpc('projects:create', 'Second campaign', 'branding');
  const id = await baseline(api, 1);
  const [shared, badge, pending, sibling, unlabelled, foreign] = stored(id).files;
  const local = (row, id) => ({ id, source: 'manual', path: row.path, name: row.name, ext: '.png', addedAt: Date.now() });
  h.sfi().mutate(other, project => { project.files.push(local(shared, 'other-local')); });
  h.sfi().mutate(id, project => {
    project.files = [shared, badge, { ...sibling, figmaPageId: '1:2' }, { ...unlabelled, figmaPageId: null },
      { ...foreign, figmaFileKey: 'OtherFile', figmaAssetDedupKey: 'OtherFile:' + foreign.figmaAssetIdentity }];
    project.pendingFiles = [pending, local(pending, 'keep-local')];
  });
  api.clear(1);
  await hydrate(id);
  await idle(id);
  const project = stored(id);
  exact(project.files.map(r => r.name), [sibling.name, unlabelled.name, foreign.name], 'other scopes');
  assert.deepEqual(project.pendingFiles.map(r => r.source), ['manual']);
  assert.equal(stored(other).files[0].path, shared.path);
  assert.equal(fs.existsSync(badge.path), false, 'only unreferenced bytes can be deleted');
  for (const row of [shared, pending, sibling, unlabelled, foreign]) {
    assert.equal(sha(fs.readFileSync(row.path)), api.assets.get(row.figmaAssetIdentity).hash);
  }
});

test('a completed staged retry reconciles a provisional import only after release', async () => {
  const api = fixture();
  const id = await baseline(api, 1);
  const initial = api.expected(1);
  markProvisional(id);
  api.remove(1);
  api.omitted = api.pages[0].refs[0];
  await manual(id);
  await idle(id);
  assert.equal(h.sfi().classify(id), 'incomplete');
  inventory(id, api, initial, { n: 1 });
  api.omitted = null;
  api.advance();
  const hold = gate();
  let reached = false;
  globalThis.__crateSfiBeforeDelta = () => { reached = true; return hold.promise; };
  const retry = manual(id);
  try {
    await waitFor(() => reached, 'retry did not stage');
    inventory(id, api, initial, { n: 1 });
  } finally {
    globalThis.__crateSfiBeforeDelta = null;
    hold.release();
    await retry;
  }
  await idle(id);
  assert.equal(h.sfi().classify(id), 'established');
  inventory(id, api, api.expected(1), { n: 1 });
});

test('a review opened between retirement and cleanup protects cache bytes', async () => {
  const api = fixture();
  const id = await baseline(api, 0);
  const removed = api.remove(1);
  const old = stored(id).files.find(row => row.figmaAssetIdentity === removed);
  const hold = gate();
  globalThis.__crateSfiBeforeCleanup = () => hold.promise;
  let review;
  try {
    await manual(id);
    await waitFor(() => h.sfi().maps().cleanupJobs.has(id), 'no retirement cleanup');
    review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(review.token, review.error);
    exact(review.files.map(row => row.name), names(api, api.expected()), 'review excludes the retired asset');
    hold.release();
    await idle(id);
    assert.equal(sha(fs.readFileSync(old.path)), api.assets.get(removed).hash);
  } finally {
    globalThis.__crateSfiBeforeCleanup = null;
    hold.release();
    if (review?.token) await callIpcRaw('projects:package-review-closed', id, review.token);
  }
});

test('Current Page keeps the same lock across sibling-only changes and a rename, then fails closed on deletion', { timeout: 60000 }, async () => {
  for (let round = 1; round <= rounds; round++) {
    const api = fixture();
    const id = await baseline(api, 1);
    await poll(id, api);
    const refs = api.expected(1);
    for (let i = 0; i < 100; i++) api.add(2, `Sibling ${i}`);
    for (const change of ['sibling', 'rename']) {
      if (change === 'rename') api.pages[0].canvas.name = 'Updated campaign';
      api.advance();
      const start = api.requests.length;
      assert.equal((await manual(id)).success, true);
      await idle(id);
      checkRead(api.requests.slice(start), 1);
      checkScope(id, 1, api);
      inventory(id, api, refs, { n: 1 });
      assert.deepEqual(downloads(api.requests.slice(start)), []);
      assert.equal(await status(id), 'ready');
    }
    await hydrate(id);
    exact(await reviewNames(id), names(api, refs), 'renamed page review');
    api.pages[0].deleted = true;
    api.advance();
    const start = api.requests.length;
    await manual(id);
    await idle(id);
    const entry = stored(id).figmaSession.trackedFiles[0];
    assert.equal(entry.lockStatus, 'unresolved');
    assert.equal(entry.lockedPageId, null);
    assert.match(entry.statusReason, /requested-(page|node)-not-found/);
    assert.equal(await status(id), 'blocked');
    assert.match((await preScan(id)).error, /could not securely retrieve all Figma assets/i);
    // Refuse the empty Review itself, before a token can be issued.
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.equal(review.token, undefined);
    assert.match(review.error, /could not securely retrieve all Figma assets/i);
    assert.deepEqual(review.files || [], []);
    const output = path.join(h.TEST_HOME, 'blocked-output');
    const packaged = await callIpcRaw('projects:package', id, output, review.token);
    assert.equal(packaged.error, 'package_review_required');
    assert.equal(fs.existsSync(output), false);
    assert.ok(api.requests.slice(start).every(r => r.kind === 'meta' || (r.kind === 'page' && r.ids === '1:1')));
    inventory(id, api, refs, { n: 1 });
    assert.deepEqual(api.unexpected, []);
    await h.resetSfiState();
  }
});

// Each endpoint sees each failure twice per scope. Hold the fault for the
// failed operation, then retry via IPC. A failed metadata check alone can
// still be followed by a successful direct read on a user-initiated pass.
const faults = [429, 502, 503, 'ECONNRESET', 'ETIMEDOUT'];
function inject(fault) {
  if (typeof fault === 'number') return fault;
  throw Object.assign(new Error(fault), {
    code: fault, name: fault === 'ETIMEDOUT' ? 'AbortError' : 'Error',
  });
}

for (const n of [0, 1]) {
  test(`${n ? page : full} recovers on 10 consecutive rounds of metadata, document, map and CDN failures`, { timeout: 90000 }, async t => {
    const api = fixture();
    const id = await baseline(api, n);
    const endpoints = ['meta', n ? 'page' : 'full', ...(n ? ['nodes'] : []), 'images', 'cdn'];
    for (let round = 0; round < rounds; round++) {
      for (const [index, endpoint] of endpoints.entries()) {
        const fault = faults[(round + index) % faults.length];
        const label = `round ${round + 1} ${endpoint} ${fault}`;
        const before = api.expected(n);
        const added = api.add(1, `New ${round} ${index}`);
        api.advance();
        const start = api.requests.length;
        let hits = 0;
        api.intercept = r => {
          if (r.kind !== endpoint) return;
          hits++;
          return inject(fault);
        };
        const result = endpoint === 'cdn' ? await preScan(id) : await manual(id);
        api.intercept = null;
        assert.ok(hits > 0 && hits <= 2, label);
        await idle(id);
        const state = await status(id);
        assert.notEqual(state, 'scanning', label);
        if (endpoint === 'meta' && fault !== 429) {
          assert.equal(state, 'ready', label);
          inventory(id, api, api.expected(n), { n });
        } else {
          if (endpoint === 'cdn') {
            assert.match(result.error, /could not securely retrieve all Figma assets/i, label);
            assert.equal(stored(id).files.some(row => row.figmaAssetUnavailable), false);
          } else {
            assert.ok(['blocked', 'incomplete'].includes(state), `${label} reported ${state}`);
          }
          inventory(id, api, before, { n });
        }
        if (fault === 429 && endpoint !== 'cdn') {
          assert.equal(result.rateLimited, true, label);
          const count = api.requests.length;
          assert.equal((await manual(id)).rateLimited, true, label);
          assert.equal(api.requests.length, count, 'nothing sent during Retry-After');
          elapsed += 31000;
        }
        const retry = await manual(id);
        assert.equal(retry.success, true, label);
        assert.ok(!retry.skipped, label);
        await idle(id);
        assert.equal(await status(id), 'ready', label);
        checkScope(id, n, api);
        inventory(id, api, api.expected(n), { n });
        exact(downloads(api.requests.slice(start)), endpoint === 'cdn' ? [added, added] : [added], label);
      }
    }
    await hydrate(id);
    exact(await reviewNames(id), names(api, api.expected(n)), 'review after recovery');
    t.diagnostic(`${rounds} rounds, ${endpoints.length * rounds} recovered failures, ${api.requests.length} requests`);
  });
}

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function setLink(id, n, action = 'replace') {
  const result = await callIpc('projects:set-figma-link', id, {
    action, scopeMode: n ? page : full, ...(action === 'replace' ? { url: link(n || 1, 'page-id') } : {}),
  });
  assert.equal(result.success, true, result.error);
}

test('10 mid-stage unlinks discard private rows, protect referenced bytes and allow re-link', { timeout: 60000 }, async () => {
  for (let round = 1; round <= rounds; round++) {
    const api = fixture();
    connect(api);
    const { id } = await callIpc('projects:create', 'Unlink campaign', 'branding');
    // First import defers uncached bytes. Populate a warm cache through the
    // real downloader so the stage actually owns paths for the unlink job.
    const parser = new FigmaParser();
    const paths = [];
    for (const ref of api.pages[0].refs) {
      const { localPath } = await h.sfi().download(id, {
        figmaFileKey: key, figmaFileName: 'Campaign', imageRef: ref, format: 'png',
        name: parser.buildFigmaAssetName(api.assets.get(ref).name, key + '\0' + ref),
        url: `https://cdn.figma.test/${ref}.png`,
      });
      assert.ok(localPath);
      paths.push(localPath);
    }
    const hold = gate();
    let staged;
    globalThis.__crateSfiBeforeDelta = (projectId, run) => {
      if (projectId !== id) return;
      globalThis.__crateSfiBeforeDelta = null;
      staged = run.stage.files.filter(row => row.path).map(row => row.path);
      return hold.promise;
    };
    try {
      await setLink(id, 0);
      await waitFor(() => staged, 'first import did not stage');
      exact(staged, paths, 'warm cache paths');
      assert.deepEqual(stored(id).files, []);
      assert.equal((await callIpcRaw('projects:prepare-package-review', id)).error, 'figma_still_reading');
      h.sfi().mutate(id, project => {
        project.files.push({ id: 'local', source: 'manual', name: 'Local.png', ext: '.png', path: paths[0], addedAt: Date.now() });
        return project;
      });
      await setLink(id, 0, 'remove');
    } finally {
      hold.release();
    }
    await idle(id);
    assert.deepEqual(stored(id).figmaTrackedFiles, []);
    assert.equal(h.figmaRows(stored(id)).length, 0);
    exact(fs.readdirSync(cache(id)), [path.basename(paths[0])], 'unlink cleanup');
    const kept = api.assets.get(api.pages[0].refs[0]).hash;
    assert.equal(sha(fs.readFileSync(paths[0])), kept);
    await setLink(id, 2);
    await waitFor(() => h.sfi().classify(id) === 'established', 're-link did not finish');
    await idle(id);
    checkScope(id, 2, api);
    await include(id);
    await hydrate(id);
    const rows = h.figmaRows(stored(id));
    exact(rows.map(row => row.figmaAssetIdentity), api.expected(2), 're-linked page');
    for (const row of rows) assert.equal(sha(fs.readFileSync(row.path)), api.assets.get(row.figmaAssetIdentity).hash);
    assert.equal(sha(fs.readFileSync(paths[0])), kept);
    await h.resetSfiState();
  }
});

// The image map is already serialized when it is held. Its result would
// admit the stale asset if the older read were allowed to publish.
function holdMap(api) {
  const hold = gate();
  api.intercept = request => {
    if (request.kind !== 'images') return;
    api.intercept = null;
    return hold.promise;
  };
  return hold;
}

test('10 overlaps of Scan Now, scheduler and Package keep the newer entire-file review', { timeout: 60000 }, async () => {
  const api = fixture();
  const id = await baseline(api, 0);
  for (let round = 1; round <= rounds; round++) {
    // The older document omits one still-current image. Publishing it late
    // would both introduce a stale row and retire a real one.
    const first = api.pages[0];
    const keptImage = first.images.shift();
    const keptRef = first.refs.shift();
    const stale = api.add(1, `Obsolete ${round}`);
    api.advance();
    const hold = holdMap(api);
    const old = manual(id);
    let review;
    try {
      await waitFor(() => !api.intercept, 'manual image map did not start');
      const count = api.requests.length;
      scheduler.fire();
      assert.equal(scheduler.entry(id).running, false, 'timer yields to Scan Now');
      assert.equal((await manual(id)).inFlight, true, 'second manual scan coalesces');
      assert.equal(api.requests.length, count);
      first.images.pop();
      first.refs.pop();
      first.images.unshift(keptImage);
      first.refs.unshift(keptRef);
      const current = api.add(1, `Latest ${round}`);
      api.advance();
      await hydrate(id);
      exact(downloads(api.requests.slice(count)), [current], 'only the newer package read downloaded');
      review = await callIpcRaw('projects:prepare-package-review', id);
      assert.ok(review.token, review.error);
      exact(review.files.map(row => row.name), names(api, api.expected()), 'newer review');
      hold.release();
      await old;
      assert.equal(h.sfi().maps().reviewTokens.get(id), review.token);
      assert.equal(stored(id).files.some(row => row.figmaAssetIdentity === stale), false);
    } finally {
      hold.release();
      if (review?.token) await callIpcRaw('projects:package-review-closed', id, review.token);
      await old;
    }
    await idle(id);
    checkScope(id, 0, api);
    inventory(id, api, api.expected());
    await poll(id, api);
  }
});

// Register the zero-delay probe before Crate schedules its own next chunk.
// Even a descheduled CI process must run that timer between adjacent chunks.
// Use row counts and actual turns as gates, never a single wall-clock sample.
async function measuredImport(api, n) {
  const chunks = [];
  const delays = [];
  const log = console.log;
  const start = performance.now();
  let id;
  try {
    console.log = (...args) => {
      const match = /import stage \(first-import\): added=\d+ items=(\d+) rowsMs=(\d+)/.exec(args[0]);
      if (!match) return log(...args);
      const chunk = { rows: Number(match[1]), work: Number(match[2]), yielded: false };
      const at = performance.now();
      const previous = chunks.at(-1);
      if (previous) previous.yielded = previous.fired === true;
      chunks.push(chunk);
      setTimeout(() => {
        chunk.fired = true;
        delays.push(performance.now() - at);
      }, 0);
    };
    id = await create(api, n);
  } finally {
    console.log = log;
  }
  const scanMs = performance.now() - start;
  assert.equal(sum(chunks, 'rows'), api.expected(n).length);
  assert.ok(chunks.every(chunk => chunk.rows > 0 && chunk.rows <= 500));
  if (!n) assert.ok(chunks.length >= 2, 'whole-file staging spans multiple turns');
  assert.ok(chunks.slice(0, -1).every(chunk => chunk.yielded), 'a timer ran between every pair of stage chunks');
  checkRead(api.requests, n);
  checkScope(id, n, api);
  inventory(id, api, api.expected(n), { deferred: true, n });
  assert.deepEqual(downloads(api.requests), []);
  return { id, scanMs, chunks, delays };
}

function percentiles(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const at = p => ordered[Math.ceil(ordered.length * p) - 1].toFixed(1);
  return `${at(0.50)}/${at(0.95)}/${at(1)}`;
}

async function cycle(n, samples, consolidate) {
  const api = fixture(true);
  assert.ok(api.expected().length > 500);
  const { id, scanMs, chunks, delays } = await measuredImport(api, n);
  const initial = api.expected(n);
  const firstRead = api.requests.slice();
  await poll(id, api);
  await include(id);
  const hydrateStart = performance.now();
  await hydrate(id);
  const hydrateMs = performance.now() - hydrateStart;
  exact(downloads(api.requests), initial, 'hydrated once');
  inventory(id, api, initial, { n });
  const start = api.requests.length;
  const changed = api.edit(consolidate);
  const editStart = performance.now();
  const result = await manual(id);
  assert.equal(result.success, true);
  assert.ok(!result.skipped);
  await idle(id);
  const editMs = performance.now() - editStart;
  checkRead(api.requests.slice(start), n);
  checkScope(id, n, api);
  assert.equal(await status(id), 'ready');
  const expected = api.expected(n);
  // Scan Now eagerly fetched both changes. Check its result directly, before
  // any subsequent pre-package scan has a chance to repair the inventory.
  inventory(id, api, expected, { n });
  const packageStart = performance.now();
  await checkPackage(id, api, expected);
  const packageMs = performance.now() - packageStart;
  exact(downloads(api.requests.slice(start)), changed, 'incremental downloads');
  const requests = api.requests;
  assert.deepEqual(api.unexpected, []);
  const metrics = {
    scanMs, hydrateMs, editMs, packageMs, chunks, delays,
    nodes: sum(firstRead, 'nodes'), bytes: sum(firstRead, 'bytes'),
    counts: Object.fromEntries(['meta', 'depth', 'full', 'page', 'nodes', 'images', 'cdn']
      .map(kind => [kind, requests.filter(r => r.kind === kind).length])),
  };
  assert.ok(metrics.counts.meta <= (n ? 4 : 5), 'no redundant version checks');
  samples.push(metrics);
}

test('10 paired cycles from link to reviewed edits on the same five-page file', { timeout: 240000 }, async t => {
  const whole = [];
  const single = [];
  for (let i = 1; i <= rounds; i++) {
    // Alternate order to avoid consistently charging startup to one scope.
    for (const n of i % 2 ? [0, 1] : [1, 0]) {
      await t.test(`${n ? page : full} cycle ${i}`, { timeout: 30000 }, async () => {
        // Every initial full scan stages, downloads and verifies 506 images.
        // Keep both a large final package and many bulk-delete regressions.
        await cycle(n, n ? single : whole, i > 1 && i < rounds);
      });
    }
  }
  for (const [label, samples] of [[full, whole], [page, single]]) {
    if (!samples.length) continue;
    const chunks = samples.flatMap(sample => sample.chunks);
    const delays = samples.flatMap(sample => sample.delays);
    const first = samples[0];
    t.diagnostic(`${label} n=${samples.length} ms p50/p95/max: link+scan ${percentiles(samples.map(s => s.scanMs))}, ` +
      `hydrate ${percentiles(samples.map(s => s.hydrateMs))}, rescan ${percentiles(samples.map(s => s.editMs))}, ` +
      `review+package ${percentiles(samples.map(s => s.packageMs))}, ` +
      `stage work ${percentiles(chunks.map(c => c.work))}, timer ${percentiles(delays)}. ` +
      `First read: ${first.nodes} nodes, ${first.bytes} bytes. Requests per cycle ${JSON.stringify(first.counts)}`);
    for (const sample of samples) assert.deepEqual(sample.counts, first.counts);
  }
  assert.equal(whole.length, rounds);
  assert.equal(single.length, rounds);
  for (let i = 0; i < rounds; i++) {
    assert.ok(single[i].nodes < whole[i].nodes);
    assert.ok(single[i].bytes < whole[i].bytes);
  }
  // Use ten-scan totals, never a one-off wall-time race on a busy CI host.
  assert.ok(sum(single, 'scanMs') < sum(whole, 'scanMs'), 'page scans should take less total time');
  assert.ok(sum(single, 'hydrateMs') < sum(whole, 'hydrateMs'), 'page hydration should take less total time');
  assert.ok(sum(single, 'editMs') < sum(whole, 'editMs'), 'page rescans should take less total time');
});

test('10 explicit switches A → B → Entire File → A fence late reads and package only the current scope', { timeout: 90000 }, async () => {
  for (let round = 1; round <= rounds; round++) {
    const api = fixture();
    const id = await baseline(api, 1);
    const stale = api.add(1, 'Late A');
    api.advance();
    const hold = holdMap(api);
    const old = manual(id);
    try {
      await waitFor(() => !api.intercept, 'Page A did not reach its image map');
      for (const n of [2, 0, 1]) {
        const before = new Map(stored(id).files.map(row => [row.figmaAssetIdentity, row.figmaPageId]));
        if (n === 0) api.edit(); // Entire File must now retire the two obsolete A fills.
        const start = api.requests.length;
        await setLink(id, n, n === 0 ? 'preserve' : 'replace');
        await waitFor(() => api.requests.slice(start).some(r => r.kind === 'images'), 'new scope did not scan');
        await idle(id);
        if (n === 2) {
          hold.release();
          await old;
          await idle(id);
          assert.ok(!downloads(api.requests).includes(stale), 'late A cannot download into B');
        }
        checkRead(api.requests.slice(start), n);
        checkScope(id, n, api);
        await hydrate(id);
        const refs = api.expected(n);
        // PR-3.11 preserves other pages and unlabelled rows in the project.
        // The package and its review contain only the selected page.
        const retained = n ? [...before.keys()].filter(ref => !refs.includes(ref)) : [];
        inventory(id, api, [...refs, ...retained]);
        if (n) {
          for (const row of stored(id).files) {
            const ref = row.figmaAssetIdentity;
            assert.equal(row.figmaPageId, refs.includes(ref) ? `1:${n}` : before.get(ref), row.name);
          }
        }
        await checkPackage(id, api, refs);
        if (n !== 1) {
          await callIpc('projects:start-watching', id);
          await idle(id);
        }
      }
    } finally {
      hold.release();
      await old;
    }
    for (const shared of api.expected(1).filter(ref => api.expected(2).includes(ref))) {
      assert.equal(downloads(api.requests).filter(ref => ref === shared).length, 1, 'shared asset is retained');
    }
    await h.resetSfiState();
  }
});
