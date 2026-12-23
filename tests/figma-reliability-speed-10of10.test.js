'use strict';

// Exercise the same main-process IPC, parser, stream reader and disk cache
// as the SFI integration tests. Only the account, desktop and HTTP are synthetic.
// Run again with CRATE_SFI_BACKEND=sqlite to exercise the other project store.
const test = require('node:test');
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
        pendingScan: id => figmaPendingCommits.get(id)?.scanResult?.scopeEntries,
        forgetSummaries: forgetFigmaDocumentSummaries,
        // What a new process no longer knows. Only SQLite keeps the scan rows.
        restart() {
          forgetFigmaDocumentSummaries();
          clearFigmaWrittenReadSequences();
          for (const map of [figmaRowDocumentVersions, figmaConfirmedEdits, figmaPackageTransferBlocks, figmaScanStateMemoryRows]) map.clear();
        },
        keptDocument: id => [...figmaDocumentSummaries].find(([key]) => JSON.parse(key)[0] === id)?.[1],
        versionRecord: id => [...figmaVerifiedReads].find(([key]) => JSON.parse(key)[0] === id)?.[1].row.documentVersion,
        confirmedEdit: id => figmaConfirmedEdits.has(id),
        clearRequestState: clearFigmaRequestState,
        onceReadNumbered(id, fn) {
          const set = figmaWrittenReadSequences.set;
          figmaWrittenReadSequences.set = function (key, ...args) {
            if (JSON.parse(key)[0] === id) {
              delete figmaWrittenReadSequences.set;
              queueMicrotask(fn);
            }
            return set.call(this, key, ...args);
          };
        },
        reconnect: () => advanceFigmaConnectionGeneration(),
        relink: id => advanceFigmaScopeRevision(id),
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
const { busy, scheduler, pendingScan, forgetSummaries, restart, keptDocument, versionRecord, confirmedEdit, clearRequestState, onceReadNumbered, reconnect, relink,
  reconnectDuringDiscovery, resetUsage, stateStore, projectStore } = globalThis.__figmaReliability;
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
  let version = 1;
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
    version++;
    return pages[n - 1].refs.pop();
  }
  function clear(n) {
    for (const p of n ? [pages[n - 1]] : pages) {
      p.canvas.children.splice(1); // keep the page and its TEXT node
      p.empty = true;
    }
    version++;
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
    version++;
    return [replacement, added];
  }
  const countNodes = node => 1 + (node.children || []).reduce((total, child) => total + countNodes(child), 0);

  // Capture the response at dispatch, before any gate. A delayed older read
  // must receive its own version even if the test edits the document meanwhile.
  async function fetch(rawUrl, options) {
    const url = new URL(rawUrl);
    const base = `/v1/files/${key}`;
    const ids = url.searchParams.get('ids');
    const canvases = pages.filter(p => !p.deleted).map(p => p.canvas);
    const modified = new Date(Date.UTC(2026, 0, 1, 0, version)).toISOString();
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
        payload = { file: api.metaVersion === null ? { name: doc.name, last_touched_at: modified }
          : api.timestampOnly ? { name: doc.name, last_touched_at: '2026-01-01T00:00:00Z' }
          : { name: doc.name, version: doc.version, last_touched_at: modified } };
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
        payload = { ...doc, nodes: { [componentId]: { document, components } } };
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
    advance() { version++; }, rewind() { version--; } };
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

// A photo-only project with two Figma files. Each has its own fixture.
async function twoPhotoFiles(n, { otherPhoto = true } = {}) {
  const a = exportFixture(), b = exportFixture(), other = 'DesignSuite33';
  for (const api of [a, b]) {
    api.pages[0].images.length = 0;
    if (api === a || otherPhoto) api.add(1, api === a ? 'Photo' : 'Other photo');
  }
  const id = await create(a, n);
  await include(id);
  await hydrate(id);
  h.sfi().mutate(id, project => {
    project.figmaTrackedFiles.push(JSON.parse(JSON.stringify(project.figmaTrackedFiles[0]).replaceAll(key, other)));
    delete project.figmaSession; // rebuild the session from both locators
  });
  h.setFetchHandler((url, options) => {
    const text = String(url);
    const inB = text.includes(other) || b.assets.has(new URL(text).pathname.slice(1, -4));
    return inB ? b.fetch(text.replace(other, key), options) : a.fetch(url, options);
  });
  return { id, a, b };
}

// Fails the next lookups of the saved scan row.
function failLookups(t) {
  const store = stateStore(), get = store.getFigmaScanState;
  let failures = 0;
  store.getFigmaScanState = function (...key) {
    if (failures > 0) {
      failures -= 1;
      throw new Error('synthetic lookup failure');
    }
    return get.apply(this, key);
  };
  t.after(() => { store.getFigmaScanState = get; });
  return { fail(count) { failures = count; }, left: () => failures };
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
    await poll(id, api, 'waiting');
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
        await poll(id, api, 'waiting');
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
// After one 404 the fallback request names the version instead, unless it
// fails too. A saved row from the fallback matches no later check either.
for (const n of [1, 0]) {
  for (const { scenario, early, limited, photoOnly, unversioned, missing, fallback = 200, change } of [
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
    { scenario: 'one 404', missing: true },
    { scenario: 'one 404 on a limited seat', missing: true, limited: true },
    { scenario: 'one 404, photo only', missing: true, photoOnly: true },
    { scenario: 'one 404, photo only limited seat', missing: true, photoOnly: true, limited: true },
    { scenario: 'one 404, edit', missing: true, change: 'edit' },
    { scenario: 'one 404, edit on a limited seat', missing: true, change: 'edit', limited: true },
    { scenario: 'one 404, older version again', missing: true, change: 'rewind' },
    { scenario: 'one 404 and no fallback', missing: true, fallback: 500 },
    { scenario: 'one 404 and no fallback on a limited seat', missing: true, fallback: 500, limited: true },
    { scenario: 'one 404 and no fallback, edit', missing: true, fallback: 500, change: 'edit' },
    { scenario: 'one 404 and no fallback, edit on a limited seat', missing: true, fallback: 500, change: 'edit', limited: true },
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
          return missing ? 404 : unversioned ? 200 : 500;
        }
        if (request.kind === 'depth') return fallback;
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
        assert.deepEqual([token?.source, token?.version ?? null],
          missing && fallback === 200 ? ['depth1', '3'] : [unversioned ? 'meta' : undefined, null], 'the saved scan');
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

  // The file can also be edited around that 404, or not at all.
  for (const limited of [false, true]) {
    for (const { scenario, edit, photoOnly, again, rewind, unversioned, stops, after = 'ready' } of [
      { scenario: 'no edit' },
      { scenario: 'no edit, a second click with a 404', again: true },
      { scenario: 'edit before the fallback', edit: 'meta' },
      { scenario: 'edit before the document', edit: 'depth', stops: true, after: 'waiting' },
      { scenario: 'edit before the document, photo only', edit: 'depth', photoOnly: true },
      { scenario: 'edit before the document, photo only, then the older version', edit: 'depth', photoOnly: true, rewind: true, after: 'waiting' },
      { scenario: 'edit after Package', edit: 'later', after: 'waiting' },
      { scenario: 'next check names no version', unversioned: true, after: 'waiting' },
    ]) {
      test(`P0 one 404 on Package's version check: ${n ? page : full} ${scenario}${limited ? ' on a limited seat' : ''}`, async t => {
        t.after(() => clearRequestState());
        const api = exportFixture();
        if (photoOnly) api.pages[0].images.length = 0;
        const expected = [api.add(1, 'Photo'), ...(photoOnly ? [] : ['41:1', '41:2'])];
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
        const change = () => {
          expected.unshift(api.add(1, 'New photo'));
          api.advance();
        };
        let asked = false;
        // The reply was captured before this, so an edit here comes after it.
        api.intercept = request => {
          const first = request.kind === 'meta' && !asked;
          asked ||= first;
          if (request.kind === edit && (first || edit === 'depth')) change();
          return first ? 404 : 200;
        };
        const start = api.requests.length;
        const result = await preScan(id);
        await idle(id);
        const kinds = api.requests.slice(start).map(r => r.kind);
        assert.deepEqual(kinds.slice(0, 3), ['meta', 'depth', n ? 'page' : 'full']);
        assert.equal(kinds.filter(kind => ['depth', 'page', 'full'].includes(kind)).length, 2, 'one document read');
        assert.equal(result.figmaImport, undefined);
        if (stops) assert.match(result.error, /could not securely retrieve/i);
        else assert.equal(result.error, undefined);
        if (again) {
          asked = false;
          const second = api.requests.length;
          assert.equal((await preScan(id)).error, undefined);
          await idle(id);
          assert.deepEqual(api.requests.slice(second).map(r => r.kind), ['meta', 'depth'], 'no second document read');
        }
        api.intercept = null;
        if (edit === 'later') change();
        if (rewind) {
          // The older version never had the new photo.
          api.rewind();
          api.pages[0].images.pop();
          api.pages[0].refs.pop();
          expected.shift();
        }
        api.timestampOnly = unversioned === true;
        await poll(id, api, after); // one metadata request, nothing else
        api.timestampOnly = false;
        if (after === 'waiting') {
          assert.match(stored(id).figmaSession.trackedFiles[0].warning,
            /^Figma file updated\. Use Scan Now in Settings to read it/);
          assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
          await hydrate(id);
        } else {
          assert.equal(stored(id).figmaSession.trackedFiles[0].warning ?? null, null);
        }
        await confirmAfterPoll(t, id, api, expected);
        checkScope(id, n, api);
      });
    }
  }

  // The last moment a click can lose its login, link or account: as its scan is
  // saved. The version it read then vouches for nothing, and neither do the
  // exports of the document it holds.
  for (const photoOnly of [true, false]) for (const [scenario, change, stopped = /could not securely retrieve/i] of [
    ['reconnect', reconnect],
    ['link change', relink],
    ['account change', h.bumpAccountGeneration, /^Sign in to Crate/], // ends the whole click
    ['pause', id => callIpcRaw('projects:pause', id), null],
    ['deletion', id => callIpcRaw('projects:delete', id), null],
  ]) {
    test(`P0 one 404 on Package's version check: ${n ? page : full} ${scenario} as the scan is saved${photoOnly ? '' : ' with exports'}`, async t => {
      const store = stateStore(), put = store.putFigmaScanState;
      t.after(() => {
        store.putFigmaScanState = put;
        clearRequestState();
      });
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      let asked = false, changed = false;
      api.intercept = request => {
        const first = request.kind === 'meta' && !asked;
        asked ||= first;
        return first ? 404 : 200;
      };
      store.putFigmaScanState = function (...args) {
        const result = put.apply(this, args);
        store.putFigmaScanState = put;
        changed = true;
        change(id);
        return result;
      };
      const result = await preScan(id).catch(({ message }) => ({ error: message }));
      await idle(id);
      assert.equal(changed, true);
      if (stopped) assert.match(result.error, stopped);
      else assert.equal(result, null);
      assert.equal(versionRecord(id), undefined);
      if (scenario === 'deletion') return;
      if (scenario === 'pause') {
        await callIpcRaw('projects:start-watching', id);
        await waitFor(() => scheduler.has(id), 'the project did not resume');
        await idle(id);
      }
      await hydrate(id);
      await confirmAfterPoll(t, id, api, [photo, ...(photoOnly ? [] : ['41:1', '41:2'])]);
      checkScope(id, n, api);
    });
  }

  // Scan Now can start first and replace the document kept for this file while
  // Package works. Package answers for the one it read or reused itself, and
  // takes its exports only from that one.
  for (const photoOnly of [true, false]) for (const { scenario, before, joins, plain, edit } of [
    { scenario: 'edit', edit: true },
    { scenario: 'edit while Package reuses its document', before: 'failed', edit: true },
    { scenario: 'edit while Package reuses its import', before: 'finished', edit: true },
    { scenario: 'no edit while Package reuses its document', before: 'failed' },
    { scenario: 'no edit while Package reuses its import', before: 'finished' },
    { scenario: 'no edit, one shared read', joins: true },
    { scenario: 'no edit, metadata answers Scan Now', plain: true },
  ]) {
    test(`P0 Scan Now during Package after a 404: ${n ? page : full} ${scenario}${photoOnly ? '' : ' with exports'}`, async t => {
      const slow = gate(), picture = gate();
      // An import with exports needs its document too. Here the kept one has the
      // edit, and so does a new one: neither belongs to the version Figma named.
      const stops = !photoOnly && edit && before === 'finished';
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const added = api.add(1, 'New photo');
      api.advance();
      if (before) {
        let asked = false;
        api.intercept = request => {
          if (request.kind === 'meta' && !asked) {
            asked = true;
            return 404;
          }
          return before === 'failed' && request.kind === 'cdn' ? 500 : 200;
        };
        assert.equal(!!(await preScan(id)).error, before === 'failed');
        await idle(id);
      }
      // Scan Now's own request is the first of each kind.
      const held = { shared: n ? 'page' : 'full', plain: 'meta' }[joins ? 'shared' : plain ? 'plain' : ''] || 'depth';
      const seen = {};
      api.intercept = async request => {
        const nth = seen[request.kind] = (seen[request.kind] || 0) + 1;
        if (request.kind === held && nth === 1) await slow.promise;
        if (request.kind === 'meta') return plain && nth === 1 ? 200 : 404;
        // Package holds its version here if it has no photo left to download.
        if (before === 'finished' ? request.kind === 'depth' && nth === 2 : request.kind === 'cdn') await picture.promise;
        return 200;
      };
      const documents = () => (seen.page || 0) + (seen.full || 0);
      let scan, attempt;
      try {
        scan = manual(id);
        await waitFor(() => seen[held], 'Scan Now never asked');
        attempt = preScan(id);
        if (joins) {
          await waitFor(() => seen.depth === 2, 'Package never asked for the version');
          await new Promise(resolve => setImmediate(resolve));
          slow.release();
        }
        await waitFor(() => before === 'finished' ? seen.depth === 2 : seen.cdn, 'Package did not get far enough');
        if (edit) {
          api.add(1, 'Later photo');
          api.advance();
        }
        slow.release();
        await waitFor(() => plain ? keptDocument(id)?.changeToken.source === 'meta'
          : keptDocument(id)?.summary.version === (edit ? '4' : '3'), 'Scan Now kept no document');
      } finally {
        slow.release();
        picture.release();
      }
      const result = await attempt;
      await scan;
      await idle(id);
      api.intercept = null;
      if (stops) {
        assert.match(result.error, /could not securely retrieve/i);
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
      } else assert.equal(result.error, undefined);
      assert.equal(result.figmaImport, undefined);
      assert.equal(documents(), stops || !(joins || before) ? 2 : 1, 'document reads');
      assert.equal(stored(id).files.filter(row => row.figmaAssetIdentity === added).length, 1);
      await poll(id, api, edit ? 'waiting' : 'ready');
      const { warning } = stored(id).figmaSession.trackedFiles[0];
      if (edit) assert.match(warning, /^Figma file updated\. Use Scan Now in Settings to read it/);
      else assert.equal(warning ?? null, null);
      await hydrate(id);
      await confirmAfterPoll(t, id, api, [photo, added, ...(edit ? [api.expected().at(-1)] : []), ...(photoOnly ? [] : ['41:1', '41:2'])]);
      checkScope(id, n, api);
    });
  }

  // Two versions of the first page: `older`, and `newer` with one more photo
  // and, unless `photoOnly`, one more export. show() makes Figma answer with
  // either, or with its older version again.
  const versions = (api, photoOnly) => {
    const { images, refs } = api.pages[0];
    const snapshot = () => ({ images: [...images], refs: [...refs] });
    const older = snapshot();
    const later = api.add(1, 'Later photo');
    if (!photoOnly) {
      images.push({ id: '41:3', name: 'Extra', type: 'VECTOR' });
      addExport(api, images.at(-1));
    }
    const newer = snapshot();
    let shown = newer;
    const show = next => {
      if (next !== shown) (next === newer ? api.advance : api.rewind)();
      shown = next;
      images.splice(0, images.length, ...next.images);
      refs.splice(0, refs.length, ...next.refs);
    };
    api.advance(); // `newer` is one version on
    show(older);
    return { older, newer, show, later };
  };

  // Scan Now reads the older version again while Package works on a newer one.
  // Package must not list the exports of one and the photos of the other. With
  // photos only it succeeds, and answers for the version it read itself.
  for (const { scenario, again, photoOnly } of [
    { scenario: 'then metadata answers' },
    { scenario: 'then a second 404', again: true },
    { scenario: 'photos only', photoOnly: true },
  ]) {
    test(`P0 Scan Now of an older version during Package after a 404: ${n ? page : full} ${scenario}`, async t => {
      const slow = gate(), picture = gate();
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const { older, newer, show, later } = versions(api, photoOnly);
      const seen = {};
      api.intercept = async ({ kind }) => {
        const nth = seen[kind] = (seen[kind] || 0) + 1;
        if (kind === 'depth' && nth === 1) await slow.promise; // Scan Now's
        if (kind === 'depth' && nth === 2) show(newer); // after Package's reply, before its document
        if (kind === 'cdn') await picture.promise;
        return kind === 'meta' ? 404 : 200;
      };
      let scan, attempt;
      try {
        scan = manual(id);
        await waitFor(() => seen.depth, 'Scan Now never asked');
        attempt = preScan(id);
        await waitFor(() => seen.cdn, 'Package did not get far enough');
        const newest = keptDocument(id).summary.version; // Package's own
        show(older);
        slow.release();
        await waitFor(() => keptDocument(id)?.summary.version !== newest, 'Scan Now kept no document');
        show(newer);
      } finally {
        slow.release();
        picture.release();
      }
      const result = await attempt;
      await scan;
      await idle(id);
      if (photoOnly) {
        assert.equal(result.error, undefined);
        api.intercept = null;
        await poll(id, api, 'ready');
        show(older); // not what Package read
        await poll(id, api, 'waiting');
        await hydrate(id);
        await confirmAfterPoll(t, id, api, [photo]);
        checkScope(id, n, api);
        return;
      }
      assert.match(result.error, /could not securely retrieve/i);
      assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
      api.intercept = null;
      await poll(id, api, 'waiting');
      assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
      if (again) {
        show(older);
        api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
      }
      await hydrate(id);
      await confirmAfterPoll(t, id, api, [photo, '41:1', '41:2', ...(again ? [] : [later, '41:3'])]);
      checkScope(id, n, api);
    });
  }

  // A read whose fallback named one version can hold the next one. If a later
  // fallback names the older version again, neither that import nor its kept
  // document is what Figma has now. Review and Package follow at once here:
  // every version check gets a 404, and no ordinary scan comes in between.
  for (const { by, exports: withExports, limited, refused } of [
    { by: 'Scan Now' },
    { by: 'Scan Now', exports: true },
    { by: 'Scan Now', limited: true },
    { by: 'Scan Now', exports: true, refused: true },
    { by: 'Package' },
    { by: 'Package', limited: true },
    { by: 'Package', refused: true },
  ]) {
    test(`P0 a second 404 names the version before the import: ${n ? page : full} by ${by}${withExports ? ' with exports' : ''}${limited ? ' on a limited seat' : ''}${refused ? ', and no document' : ''}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (!withExports) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      const { older, newer, show, later } = versions(api, !withExports);
      const document = n ? 'page' : 'full';
      api.intercept = ({ kind }) => {
        if (kind === 'depth') show(newer);
        return kind === 'meta' ? 404 : 200;
      };
      const result = by === 'Package' ? await preScan(id) : await manual(id);
      await idle(id);
      assert.equal(result.error, undefined);
      assert.ok(stored(id).files.some(row => row.figmaAssetIdentity === later));
      show(older);
      api.intercept = ({ kind }) => kind === 'meta' ? 404 : refused && kind === document ? 429 : 200;
      const start = api.requests.length;
      const expected = [photo, ...(withExports ? ['41:1', '41:2'] : [])];
      if (refused) {
        assert.match((await preScan(id)).error, /could not securely retrieve/i);
        await idle(id);
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        elapsed += 31000; // the synthetic Retry-After
        api.intercept = null;
      }
      await hydrate(id);
      if (!refused) {
        assert.deepEqual(api.requests.slice(start).map(r => r.kind).filter(kind => ['meta', 'depth', document].includes(kind)),
          ['meta', 'depth', document], 'one new document');
      }
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // The kept document can also be another than the import's when /meta answers.
  // Package then uses that document alone, also when a lookup of the saved scan
  // fails as the click, or its confirmation, asks for it.
  for (const failures of [0, 1, 2]) {
    test(`P0 a saved import without a 404 and the document of another version: ${n ? page : full}${failures ? `, ${failures} failed lookups` : ''}`, async t => {
      const answer = gate(), lookups = failLookups(t);
      t.after(() => clearRequestState());
      const api = exportFixture();
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const { older, newer, show } = versions(api);
      api.intercept = ({ kind }) => {
        if (kind === 'meta') show(newer);
        return 200;
      };
      assert.equal((await manual(id)).success, true);
      await idle(id);
      show(older);
      let asked = 0;
      api.intercept = async ({ kind }) => {
        if (kind !== 'meta') return 200;
        asked += 1;
        if (asked === 1) await answer.promise;
        if (asked !== 2) lookups.fail(failures); // Scan Now asks second
        return 200;
      };
      const start = api.requests.length;
      let scan, attempt;
      try {
        const newest = keptDocument(id).summary.version;
        attempt = preScan(id);
        await waitFor(() => asked, 'Package never asked');
        scan = manual(id);
        await waitFor(() => keptDocument(id).summary.version !== newest, 'Scan Now kept no document');
      } finally {
        answer.release();
      }
      const result = await attempt;
      await scan;
      await idle(id);
      assert.equal(result.error, undefined);
      // Package asks for the links of its document's photos, and reads nothing.
      const read = [n ? 'page' : 'full', 'images'];
      assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta', 'meta', ...read, 'images']);
      await confirmAfterPoll(t, id, api, [photo, '41:1', '41:2']);
      assert.equal(lookups.left(), 0);
      checkScope(id, n, api);
    });
  }

  // An unedited file: a failed lookup neither forgets the version of the import
  // nor costs a document. After a second failure the kept one is used.
  for (const { failures, seat, photoOnly } of [
    { failures: 1, photoOnly: true }, { failures: 1 }, { failures: 1, photoOnly: true, seat: 'low' },
    { failures: 2, photoOnly: true }, { failures: 2 }, { failures: 2, photoOnly: true, seat: 'low' },
  ]) {
    test(`P0 ${failures} failed lookups without an edit: ${n ? page : full}${seat ? ' on a limited seat' : ''}${photoOnly ? '' : ' with exports'}`, async t => {
      const lookups = failLookups(t);
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (seat) projectStore().set('figmaRequestState', { rateLimitType: seat });
      api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
      assert.equal((await manual(id)).success, true);
      await idle(id);
      api.intercept = ({ kind }) => {
        if (kind === 'depth') lookups.fail(failures);
        return kind === 'meta' ? 404 : 200;
      };
      const start = api.requests.length;
      await hydrate(id);
      assert.deepEqual(api.requests.slice(start).map(r => r.kind).filter(kind => kind !== 'render' && kind !== 'cdn'),
        ['meta', 'depth', ...(failures === 2 ? ['images'] : [])]);
      assert.equal(lookups.left(), 0);
      api.intercept = null;
      await poll(id, api, 'ready');
      assert.equal(stored(id).figmaSession.trackedFiles[0].warning ?? null, null);
      await confirmAfterPoll(t, id, api, [photo, ...(photoOnly ? [] : ['41:1', '41:2'])]);
      checkScope(id, n, api);
    });
  }

  // An unedited file costs exactly what it did before, on every path.
  for (const { seat, noMeta } of [{ seat: 'a regular seat' }, { seat: 'a limited seat' }, { seat: 'a token without /meta', noMeta: true }]) {
    for (const photoOnly of [true, false]) {
      test(`P0 requests after a 404 without an edit: ${n ? page : full} ${seat}${photoOnly ? '' : ' with exports'}`, async t => {
        t.after(() => clearRequestState());
        const api = exportFixture();
        if (photoOnly) api.pages[0].images.length = 0;
        const photo = api.add(1, 'Photo');
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        if (seat === 'a limited seat') projectStore().set('figmaRequestState', { rateLimitType: 'low' });
        api.intercept = ({ kind }) => kind === 'meta' ? (noMeta ? 403 : 404) : 200;
        const requests = async run => {
          const start = api.requests.length;
          const result = await run(id);
          assert.equal(result.error, undefined);
          await idle(id);
          return api.requests.slice(start).map(r => r.kind);
        };
        const version = noMeta ? ['depth'] : ['meta', 'depth'];
        const document = [n ? 'page' : 'full', ...(n ? ['nodes'] : [])];
        const read = await requests(preScan);
        assert.deepEqual(read.slice(0, 3), ['meta', 'depth', document[0]], 'Package');
        assert.equal(read.filter(kind => kind === document[0]).length, 1);
        assert.deepEqual(await requests(preScan), version, 'a second Package');
        const scan = await requests(manual);
        assert.deepEqual(scan.slice(0, version.length + 1), [...version, document[0]], 'Scan Now');
        assert.equal(scan.filter(kind => kind === document[0]).length, 1);
        assert.deepEqual(await requests(preScan), version, 'Package after Scan Now');
        assert.deepEqual(await requests(preScan), version, 'and again');
        await confirmAfterPoll(t, id, api, [photo, ...(photoOnly ? [] : ['41:1', '41:2'])]);
        checkScope(id, n, api);
      });
    }
  }

  // A click that stops after it took its read number leaves the import as it
  // was. The next one still knows which document that came from.
  test(`P0 a click stopped after a 404, then another one: ${n ? page : full}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const photo = api.add(1, 'Photo');
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
    assert.equal((await manual(id)).success, true);
    await idle(id);
    onceReadNumbered(id, () => callIpcRaw('projects:pause', id));
    assert.equal(await preScan(id), null);
    await callIpcRaw('projects:start-watching', id);
    await waitFor(() => scheduler.has(id), 'the project did not resume');
    await idle(id);
    const start = api.requests.length;
    assert.equal((await preScan(id)).error, undefined);
    await idle(id);
    assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta', 'depth'], 'it reuses the import');
    api.intercept = null;
    await poll(id, api, 'ready');
    await confirmAfterPoll(t, id, api, [photo]);
    checkScope(id, n, api);
  });

  // A click that reuses an import reads no document. Only the import's own
  // version can vouch for it: a kept document may be gone, or be another one.
  test(`P0 an import reused after a 404 without its document: ${n ? page : full}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const photo = api.add(1, 'Photo');
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
    assert.equal((await manual(id)).success, true);
    await idle(id);
    forgetSummaries(id); // as a new login does
    const start = api.requests.length;
    assert.equal((await preScan(id)).error, undefined);
    await idle(id);
    assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta', 'depth'], 'it reuses the import');
    api.intercept = null;
    await poll(id, api, 'ready');
    await confirmAfterPoll(t, id, api, [photo]);
    checkScope(id, n, api);
  });

  // Both tries of every lookup of the saved scan fail in turn, from a Scan Now
  // that reads the next version to the end of the click after it. The package
  // is of the version that click names, or there is none.
  for (const missing of [false, true]) {
    test(`P0 every failed lookup in turn: ${n ? page : full} ${missing ? 'with' : 'without'} a 404`, async t => {
      const store = stateStore(), get = store.getFigmaScanState;
      t.after(() => {
        store.getFigmaScanState = get;
        clearRequestState();
      });
      let seen, failing = 0;
      do {
        const api = exportFixture();
        const photo = api.add(1, 'Photo');
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        const { older, newer, show } = versions(api);
        const answers = ({ kind }) => missing && kind === 'meta' ? 404 : 200;
        api.intercept = request => {
          if (request.kind === (missing ? 'depth' : 'meta')) show(newer);
          return answers(request);
        };
        seen = 0;
        store.getFigmaScanState = function (...key) {
          seen += 1;
          if (seen === failing || seen === failing + 1) throw new Error('synthetic lookup failure');
          return get.apply(this, key);
        };
        await manual(id);
        await idle(id);
        show(older);
        api.intercept = answers;
        const result = await preScan(id);
        await idle(id);
        store.getFigmaScanState = get;
        const review = await callIpcRaw('projects:prepare-package-review', id);
        if (failing === 0) assert.equal(result.error, undefined);
        if (!result.error) assert.ok(review.token, `lookup ${failing}: ${review.error}`);
        await callIpcRaw('projects:package-review-closed', id, review.token);
        if (review.token) await checkPackage(id, api, [photo, '41:1', '41:2']);
        checkScope(id, n, api);
        await callIpc('projects:delete', id);
        failing += 1;
      } while (failing <= seen);
      assert.ok(failing > 4, 'every lookup had its turn');
    });
  }

  // The saved row names the version of its check. Its document can be the next
  // one, and after a restart only the row is left. When Figma then names the
  // older version again, neither that import nor a kept document of another
  // version may be used. An unsaved Scan Now can leave a document of the right one.
  for (const { restarts, missing, exports: withExports, unsaved } of [
    ...[false, true].flatMap(withExports => [
      { restarts: true, missing: true, exports: withExports },
      { restarts: true, missing: true, exports: withExports, unsaved: true },
      { restarts: true, exports: withExports },
      { restarts: true, exports: withExports, unsaved: true },
      { exports: withExports },
    ]),
  ]) {
    test(`P0 an import of the next version${restarts ? ' after a restart' : ''}: ${n ? page : full} ${missing ? 'with a 404' : 'without a 404'}${withExports ? ' and exports' : ''}${unsaved ? ', beside an unsaved Scan Now' : ''}`, async t => {
      const store = stateStore(), put = store.putFigmaScanState;
      t.after(() => {
        store.putFigmaScanState = put;
        clearRequestState();
      });
      const api = exportFixture();
      if (!withExports) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const { older, newer, show, later } = versions(api, !withExports);
      const answers = ({ kind }) => missing && kind === 'meta' ? 404 : 200;
      api.intercept = request => {
        if (request.kind === (missing ? 'depth' : 'meta')) show(newer);
        return answers(request);
      };
      assert.equal((await manual(id)).success, true);
      await idle(id);
      assert.ok(stored(id).files.some(row => row.figmaAssetIdentity === later));
      if (restarts) restart();
      show(older);
      api.intercept = answers;
      if (unsaved) {
        store.putFigmaScanState = () => {
          store.putFigmaScanState = put;
          return false;
        };
        await manual(id);
        await idle(id);
        assert.equal(store.putFigmaScanState, put, 'the save was refused');
      }
      const start = api.requests.length;
      await hydrate(id);
      const document = n ? 'page' : 'full';
      assert.equal(api.requests.slice(start).filter(r => r.kind === document).length, unsaved ? 0 : 1);
      await confirmAfterPoll(t, id, api, [photo, ...(withExports ? ['41:1', '41:2'] : [])]);
      checkScope(id, n, api);
    });
  }

  // Without an edit the saved row is enough, on the store that keeps it.
  for (const limited of [false, true]) {
    test(`P0 no edit after a 404 and a restart: ${n ? page : full}${limited ? ' on a limited seat' : ''}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
      assert.equal((await manual(id)).success, true);
      await idle(id);
      restart();
      const saved = h.SFI_BACKEND === 'sqlite';
      api.intercept = null;
      await poll(id, api, saved ? 'ready' : 'pending');
      const note = stored(id).figmaSession.trackedFiles[0].warning ?? null;
      if (saved) assert.equal(note, null);
      else assert.match(note, /^Use Scan Now in Settings to read this Figma file/);
      if (saved) {
        const review = await callIpcRaw('projects:prepare-package-review', id);
        assert.ok(review.token, 'no edit was seen');
        await callIpcRaw('projects:package-review-closed', id, review.token);
      }
      api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
      const start = api.requests.length;
      await hydrate(id);
      const kinds = api.requests.slice(start).map(r => r.kind);
      if (saved) assert.deepEqual(kinds, ['meta', 'depth'], 'it reuses the import');
      else assert.equal(kinds.filter(kind => kind === (n ? 'page' : 'full')).length, 1);
      api.intercept = null;
      await poll(id, api, 'ready');
      await confirmAfterPoll(t, id, api, [photo]);
      checkScope(id, n, api);
    });
  }

  // An import whose document named no version may be of another one than the
  // kept document. Package then takes everything from that document.
  test(`P0 a saved import without a version beside the document of the named one: ${n ? page : full}`, async t => {
    const store = stateStore(), put = store.putFigmaScanState;
    t.after(() => {
      store.putFigmaScanState = put;
      clearRequestState();
    });
    const api = exportFixture();
    const photo = api.add(1, 'Photo');
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const { older, newer, show } = versions(api);
    api.documentVersion = null;
    api.intercept = ({ kind }) => {
      if (kind === 'meta') show(newer);
      return 200;
    };
    assert.equal((await manual(id)).success, true);
    await idle(id);
    delete api.documentVersion;
    api.intercept = null;
    show(older);
    store.putFigmaScanState = () => false;
    await manual(id);
    await idle(id);
    store.putFigmaScanState = put;
    await hydrate(id);
    await confirmAfterPoll(t, id, api, [photo, '41:1', '41:2']);
    checkScope(id, n, api);
  });

  // The same when a click could not save what it read: the next one reads no
  // document, and no check reports an edit.
  for (const { missing, photoOnly } of [{}, { missing: true }, { photoOnly: true }, { missing: true, photoOnly: true }]) {
    test(`P0 no edit after a restart and an unsaved click: ${n ? page : full}${missing ? ' with a 404' : ''}${photoOnly ? '' : ' and exports'}`, async t => {
      const store = stateStore(), put = store.putFigmaScanState;
      t.after(() => {
        store.putFigmaScanState = put;
        clearRequestState();
      });
      const api = exportFixture();
      if (photoOnly) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const answers = ({ kind }) => missing && kind === 'meta' ? 404 : 200;
      api.intercept = answers;
      assert.equal((await manual(id)).success, true);
      await idle(id);
      restart();
      store.putFigmaScanState = () => false;
      await hydrate(id);
      store.putFigmaScanState = put;
      const start = api.requests.length;
      await hydrate(id);
      const kinds = api.requests.slice(start).map(r => r.kind);
      // Package asks for the photo links when it uses the kept document alone:
      // the JSON store has no import left, and with exports the click before
      // kept a document while nothing tells which one the import came from.
      const reuses = h.SFI_BACKEND === 'sqlite' && photoOnly;
      assert.deepEqual(kinds, ['meta', ...(missing ? ['depth'] : []), ...(reuses ? [] : ['images'])]);
      api.intercept = null;
      await poll(id, api, 'ready');
      await confirmAfterPoll(t, id, api, [photo, ...(photoOnly ? [] : ['41:1', '41:2'])]);
      checkScope(id, n, api);
    });
  }

  // Exports lose their render checks when a check sees an edit. Photos have
  // none, but a project with old photos is just as old. Nothing but a complete
  // later read of the file makes it current.
  const later = async (id, change) => {
    await change(id);
    await waitFor(() => scheduler.has(id), 'the project did not resume');
    await idle(id);
  };
  const pause = id => later(id, async () => {
    await callIpcRaw('projects:pause', id);
    await callIpcRaw('projects:start-watching', id);
  });
  for (const { scenario, exports: withExports, limited, missing, unversioned, removes, between, by = hydrate } of [
    { scenario: 'then Package' },
    { scenario: 'after a 404 on Package', missing: true },
    { scenario: 'after a 404 on Package, of which only the time is known', missing: true, unversioned: true },
    { scenario: 'after a 404 on Package, of which only the time is known, on a limited seat', missing: true, unversioned: true, limited: true },
    { scenario: 'then Package, on a limited seat', limited: true },
    { scenario: 'then Package, beside exports', exports: true },
    { scenario: 'of which only the time is known', unversioned: true },
    { scenario: 'that removed a photo', removes: true },
    { scenario: 'then a pause', between: pause },
    { scenario: 'then a new connection', between: reconnect },
    { scenario: 'then a link save that fails', between: async id => {
      const result = await callIpcRaw('projects:set-figma-link', id, { action: 'replace', url: 'https://example.com/none' });
      assert.equal(result.error, 'invalid_figma_url');
    } },
    { scenario: 'then a Scan Now that fails', between: async (id, api) => {
      api.intercept = ({ kind }) => kind === (n ? 'page' : 'full') ? 500 : 200;
      await manual(id);
      api.intercept = null;
    } },
    { scenario: 'then a Scan Now that cannot download the new photo', between: async (id, api) => {
      api.intercept = ({ kind }) => kind === 'cdn' ? 500 : 200;
      await manual(id);
      await idle(id);
      api.intercept = null;
      assert.equal(stored(id).files.length, 2, 'the photo was added');
    } },
    { scenario: 'then a Package that fails', between: async (id, api) => {
      api.intercept = ({ kind }) => kind === (n ? 'page' : 'full') ? 500 : 200;
      assert.match((await preScan(id)).error, /could not securely retrieve/i);
      api.intercept = null;
    } },
    // These read the new contents but leave the removed photo in the project.
    // Package checks every photo.
    { scenario: 'that removed a photo, then Scan Now without a version', removes: true, between: async (id, api) => {
      api.intercept = ({ kind }) => kind === 'meta' ? 500 : 200;
      assert.equal((await manual(id)).success, true);
      await idle(id);
      api.intercept = null;
      assert.equal(stored(id).files.length, 2, 'the scan cleaned up');
    } },
    { scenario: 'that removed a photo, then an unsaved Scan Now', removes: true, between: async id => {
      const store = stateStore(), put = store.putFigmaScanState;
      store.putFigmaScanState = () => {
        store.putFigmaScanState = put;
        return false;
      };
      try {
        await manual(id);
        await idle(id);
        assert.equal(store.putFigmaScanState, put, 'the save was refused');
      } finally {
        store.putFigmaScanState = put;
      }
      assert.equal(stored(id).files.length, 2, 'the scan cleaned up');
    } },
    { scenario: 'then Scan Now', by: manual },
    { scenario: 'that removed a photo, then Scan Now', removes: true, by: manual },
  ]) {
    test(`P0 no Review after an edit: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      if (!withExports) api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo'), second = api.add(1, 'Second photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      if (missing) {
        api.intercept = ({ kind }) => kind === 'meta' ? 404 : 200;
        await hydrate(id);
        api.intercept = null;
      }
      const expected = [photo, ...(withExports ? ['41:1', '41:2'] : [])];
      if (removes) api.remove(1);
      else {
        expected.push(second, api.add(1, 'New photo'));
        api.advance();
      }
      if (unversioned) api.metaVersion = null;
      await poll(id, api, 'waiting');
      delete api.metaVersion;
      const refused = async () => {
        const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'refused-'));
        t.after(() => fs.rmSync(output, { recursive: true, force: true }));
        const review = await callIpcRaw('projects:prepare-package-review', id, output);
        assert.equal(review.token, undefined, 'Review opened on the old contents');
        assert.equal(review.error, 'Crate could not securely retrieve all Figma assets. No package was written. Try again.');
      };
      await refused();
      if (between) {
        await between(id, api);
        await idle(id);
        await refused();
      }
      await by(id);
      await idle(id);
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // An edit between a version check and its document is already read. A check
  // that names it, or once more the version before it, must not close Review.
  // The next edit must.
  for (const by of [manual, hydrate]) {
    test(`P0 Review after an edit during ${by === manual ? 'Scan Now' : 'Package'}: ${n ? page : full}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      api.advance();
      const { older, newer, show, later } = versions(api, true);
      api.intercept = ({ kind }) => {
        if (kind === 'meta') show(newer);
        return 200;
      };
      await by(id);
      await idle(id);
      api.intercept = null;
      await poll(id, api, 'ready');
      assert.equal(stored(id).figmaSession.trackedFiles[0].warning ?? null, null);
      exact((await reviewNames(id)), names(api, [photo, later]), 'review inventory');
      show(older);
      await poll(id, api, 'ready');
      exact((await reviewNames(id)), names(api, [photo, later]), 'review inventory');
      show(newer);
      const next = api.add(1, 'Next photo');
      api.advance();
      await poll(id, api, 'waiting');
      assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
      await hydrate(id);
      await confirmAfterPoll(t, id, api, [photo, later, next]);
      checkScope(id, n, api);
    });
  }

  // Package can read a second edit while a check that saw the first one is
  // still waiting for its answer. That check says nothing about what Package
  // read, so it closes no Review.
  for (const seat of [null, 'low']) test(`P0 Review after Package overtakes a check of an earlier edit: ${n ? page : full}${seat ? ' on a limited seat' : ''}`, async t => {
    const answer = gate();
    t.after(() => {
      answer.release();
      clearRequestState();
    });
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const expected = [api.add(1, 'Photo')];
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    if (seat) projectStore().set('figmaRequestState', { rateLimitType: seat });
    expected.push(api.add(1, 'New photo'));
    api.advance();
    let asked = 0;
    api.intercept = async ({ kind }) => {
      if (kind === 'meta' && ++asked === 1) await answer.promise;
      return 200;
    };
    scheduler.resetBudget();
    scheduler.fire();
    await waitFor(() => asked, 'the check never asked');
    expected.push(api.add(1, 'Newest photo'));
    api.advance();
    await hydrate(id);
    answer.release();
    await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
    await idle(id);
    exact(await reviewNames(id), names(api, expected), 'review inventory');
    await hydrate(id);
    await confirmAfterPoll(t, id, api, expected);
    checkScope(id, n, api);
  });

  // Behind an open Review, Scan Now waits to be saved while a check can already
  // see the next edit. Saving that scan does not settle it. An edit the scan
  // has read, also between its version check and its document, is none.
  for (const { scenario, edited, between, fails } of [
    { scenario: 'that saw the next edit', edited: true },
    { scenario: 'whose photos failed', fails: true },
    { scenario: 'that saw what it read' },
    { scenario: 'that saw what it read after its own check', between: true },
  ]) {
    test(`P0 a check behind a waiting Scan Now ${scenario}: ${n ? page : full}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const expected = [api.add(1, 'Photo')];
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const review = await callIpcRaw('projects:prepare-package-review', id);
      assert.ok(review.token, review.error);
      const edit = name => {
        expected.push(api.add(1, name));
        api.advance();
      };
      edit('New photo');
      api.intercept = ({ kind }) => {
        if (between && kind === 'meta' && expected.length === 2) edit('Later photo');
        return fails && kind === 'images' ? 500 : 200;
      };
      await manual(id);
      api.intercept = null;
      assert.ok(pendingScan(id), 'the scan did not wait for Review');
      if (edited) edit('Newest photo');
      const start = api.requests.length;
      scheduler.resetBudget();
      scheduler.fire();
      await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
      assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
      await callIpcRaw('projects:package-review-closed', id, review.token);
      await idle(id);
      const again = await callIpcRaw('projects:prepare-package-review', id);
      assert.equal(!!again.token, !edited && !fails, again.error);
      await callIpcRaw('projects:package-review-closed', id, again.token);
      await hydrate(id);
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // The same check while Package already downloads that edit is no news.
  test(`P0 a check behind a waiting Scan Now while Package reads: ${n ? page : full}`, async t => {
    const picture = gate(), login = gate();
    t.after(() => {
      picture.release();
      login.release();
      h.setTokenLookup(null);
      clearRequestState();
    });
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const expected = [api.add(1, 'Photo')];
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(review.token, review.error);
    expected.push(api.add(1, 'New photo'));
    api.advance();
    await manual(id);
    assert.ok(pendingScan(id), 'the scan did not wait for Review');
    expected.push(api.add(1, 'Newest photo'));
    api.advance();
    let loading = false;
    api.intercept = async ({ kind }) => {
      if (kind === 'cdn') {
        loading = true;
        await picture.promise;
      }
      return 200;
    };
    // The check waits for the stored login until Package loads its photos.
    let waiting = false;
    h.setTokenLookup(async () => {
      if (!waiting) {
        waiting = true;
        await login.promise;
      }
      return h.getStoredToken();
    });
    scheduler.resetBudget();
    scheduler.fire();
    await waitFor(() => waiting, 'no background check');
    const attempt = preScan(id);
    await waitFor(() => loading, 'Package loaded no photo');
    const start = api.requests.length;
    login.release();
    await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
    assert.ok(api.requests.slice(start).some(r => r.kind === 'meta'), 'the check did not run');
    picture.release();
    assert.equal((await attempt).error, undefined);
    await callIpcRaw('projects:package-review-closed', id, review.token);
    await idle(id);
    exact(await reviewNames(id), names(api, expected), 'review inventory');
    await confirmAfterPoll(t, id, api, expected);
    checkScope(id, n, api);
  });

  // Nothing is left to read without a link, or without the project.
  test(`P0 an edit seen before the link or the project is removed: ${n ? page : full}`, async t => {
    t.after(() => clearRequestState());
    for (const remove of ['link', 'project', 'all projects']) {
      const api = exportFixture();
      api.pages[0].images.length = 0;
      api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      api.advance();
      await poll(id, api, 'waiting');
      assert.equal(confirmedEdit(id), true);
      if (remove === 'link') {
        await setLink(id, n, 'remove');
        await idle(id);
        const review = await callIpcRaw('projects:prepare-package-review', id);
        assert.ok(review.token, review.error);
        await callIpcRaw('projects:package-review-closed', id, review.token);
      }
      if (remove === 'all projects') await callIpc('projects:delete-all');
      else await callIpc('projects:delete', id);
      assert.equal(confirmedEdit(id), false, remove);
    }
  });

  // A check that names the older version once more has read nothing, so only a
  // scan or a click settles the edit, also when the file had no photo yet.
  test(`P0 an edit seen before a check names the older version again: ${n ? page : full}`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const id = await create(api, n);
    assert.equal((await manual(id)).success, true);
    await idle(id);
    const photo = api.add(1, 'First photo');
    api.advance();
    await poll(id, api, 'waiting');
    api.rewind();
    await poll(id, api, 'ready');
    assert.equal(confirmedEdit(id), true);
    api.advance();
    await manual(id);
    await idle(id);
    assert.equal(confirmedEdit(id), false);
    await hydrate(id);
    await confirmAfterPoll(t, id, api, [photo]);
    checkScope(id, n, api);
  });

  // One edited file of two keeps Review closed until both are read again.
  for (const { by, otherPhoto } of [{ by: manual, otherPhoto: true }, { by: hydrate, otherPhoto: true }, { by: manual, otherPhoto: false }]) {
    test(`P0 no Review after an edit of one file of two: ${n ? page : full} then ${by === manual ? 'Scan Now' : 'Package'}${otherPhoto ? '' : ', first photo'}`, async t => {
      t.after(() => clearRequestState());
      const { id, a, b } = await twoPhotoFiles(n, { otherPhoto });
      assert.equal((await manual(id)).success, true);
      await idle(id);
      await hydrate(id);
      const contents = async expected => {
        const { folder } = await reviewNames(id, fs.mkdtempSync(path.join(h.TEST_HOME, 'two-')));
        t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
        const written = fs.readdirSync(folder, { recursive: true }).filter(name => name.endsWith('.png')).map(name => path.basename(name));
        exact(written, expected, 'package inventory');
      };
      const refused = async () => {
        const review = await callIpcRaw('projects:prepare-package-review', id);
        assert.equal(review.token, undefined);
        assert.match(review.error, /could not securely retrieve/i);
      };
      const added = b.assets.get(b.add(1, 'New photo')).name;
      b.advance();
      scheduler.resetBudget();
      scheduler.fire();
      await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
      await refused();
      b.intercept = ({ kind }) => kind === (n ? 'page' : 'full') ? 500 : 200;
      await manual(id); // reads the unedited file only
      await idle(id);
      await refused();
      b.intercept = null;
      await by(id);
      await idle(id);
      await contents(['Photo.png', ...(otherPhoto ? ['Other photo.png'] : []), `${added}.png`]);
      assert.deepEqual([...a.unexpected, ...b.unexpected], []);
    });
  }

  // Another page of the file, or all of it, is a new import: once that is
  // read, the edit seen before it no longer matters.
  test(`P0 no Review after an edit: ${n ? page : full} then another scope`, async t => {
    t.after(() => clearRequestState());
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const photo = api.add(1, 'Photo');
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    const added = api.add(1, 'New photo');
    api.advance();
    await poll(id, api, 'waiting');
    assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
    await setLink(id, n ? 0 : 1);
    await waitFor(() => scheduler.has(id), 'the project did not resume');
    await idle(id);
    await checkPackage(id, api, [photo, added]);
    checkScope(id, n ? 0 : 1, api);
  });

  // An open Review holds the check's result. It changes nothing on screen, but
  // Crate has seen the edit: neither a refreshed Review (a new package layout)
  // nor a package without its own scan may use the old photos.
  for (const edit of [true, false]) {
    test(`P0 a check behind an open Review: ${n ? page : full} ${edit ? 'an edit' : 'no edit'}`, async t => {
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const expected = [api.add(1, 'Photo')];
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      const output = fs.mkdtempSync(path.join(h.TEST_HOME, 'held-'));
      t.after(() => fs.rmSync(output, { recursive: true, force: true }));
      const open = await callIpcRaw('projects:prepare-package-review', id, output);
      assert.ok(open.token, open.error);
      if (edit) {
        expected.push(api.add(1, 'New photo'));
        api.advance();
      }
      scheduler.resetBudget();
      scheduler.fire();
      await waitFor(() => pendingScan(id) && !scheduler.entry(id).running, 'the check did not wait for Review');
      const again = await callIpcRaw('projects:prepare-package-review', id, output);
      assert.equal(!!again.token, !edit, again.error);
      const packaged = await callIpcRaw('projects:package', id, output, again.token || open.token);
      if (edit) {
        assert.match(packaged.error, /^Crate could not securely retrieve all Figma assets/);
        assert.deepEqual(fs.readdirSync(output), []);
        await idle(id);
        await hydrate(id);
      } else {
        assert.equal(packaged.success, true, packaged.error);
        checkPackageFiles(packaged.folderPath, api, expected);
        await idle(id);
      }
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // None of these saw an edit, so Review opens as before.
  for (const [scenario, answer, limited] of [
    ['a refused version check', 403], ['a failed version check', 500], ['a missing /meta', 404],
    ['a refused version check on a limited seat', 403, true], ['an unchanged file on a limited seat', 200, true],
  ]) {
    test(`P0 Review after ${scenario}: ${n ? page : full}`, async t => {
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const photo = api.add(1, 'Photo');
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      api.intercept = ({ kind }) => kind === 'meta' ? answer : 200;
      scheduler.resetBudget();
      scheduler.fire();
      await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
      await idle(id);
      const review = await callIpcRaw('projects:prepare-package-review', id);
      assert.ok(review.token, review.error);
      exact(review.files.map(file => file.name), names(api, [photo]), 'review inventory');
      await callIpcRaw('projects:package-review-closed', id, review.token);
    });
  }

  // Nor does an unedited file, whatever answered the version check of the last
  // click or scan, on both kinds of seat. The next checks keep Review open.
  for (const limited of [false, true]) {
    for (const { scenario, answer = 200, scan, restarts } of [
      { scenario: 'a click' }, { scenario: 'a click with a 404', answer: 404 },
      { scenario: 'a click whose version check failed', answer: 500 },
      { scenario: 'a click without access to /meta', answer: 403 },
      { scenario: 'a Scan Now with a 404', answer: 404, scan: true },
      { scenario: 'the first click after a restart', restarts: true },
      { scenario: 'the first click after a 404 and a restart', answer: 404, restarts: true },
    ]) {
      test(`P0 Review of an unedited file after ${scenario}: ${n ? page : full}${limited ? ' on a limited seat' : ''}`, async t => {
        t.after(() => clearRequestState());
        const api = exportFixture();
        api.pages[0].images.length = 0;
        const photo = api.add(1, 'Photo');
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
        const check = async () => {
          elapsed += 3700000; // past the pace of a file without /meta
          scheduler.resetBudget();
          scheduler.fire();
          await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
          await idle(id);
        };
        api.intercept = ({ kind }) => kind === 'meta' ? answer : 200;
        if (restarts) {
          assert.equal((await manual(id)).success, true);
          await idle(id);
          restart();
          await check();
        }
        if (scan) assert.equal((await manual(id)).success, true);
        else await hydrate(id);
        await idle(id);
        if (answer !== 403) api.intercept = null;
        for (let i = 0; i < 2; i += 1) {
          exact(await reviewNames(id), names(api, [photo]), 'review inventory');
          await check();
          assert.equal(await status(id), 'ready');
        }
        exact(await reviewNames(id), names(api, [photo]), 'review inventory');
        await hydrate(id);
        await checkPackage(id, api, [photo]);
        checkScope(id, n, api);
      });
    }
  }

  // When a check names nothing that can be compared, the file counts as changed,
  // for photos as for exports. One complete click opens Review again.
  for (const photoOnly of [true, false]) {
    for (const { scenario, answer = 200, restarts, unversioned } of [
      { scenario: 'names only a time', unversioned: true },
      { scenario: 'names only a time, after a 404', answer: 404, unversioned: true },
      { scenario: 'follows a scan without a version and a restart', answer: 500, restarts: true },
    ]) {
      test(`P0 one more click when a check ${scenario}: ${n ? page : full}${photoOnly ? '' : ' with exports'}`, async t => {
        t.after(() => clearRequestState());
        const api = exportFixture();
        if (photoOnly) api.pages[0].images.length = 0;
        const photo = api.add(1, 'Photo');
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        api.intercept = ({ kind }) => kind === 'meta' ? answer : 200;
        if (restarts) {
          await manual(id);
          await idle(id);
          restart();
        } else await hydrate(id);
        api.intercept = null;
        if (unversioned) api.metaVersion = null;
        scheduler.resetBudget();
        scheduler.fire();
        await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
        await idle(id);
        delete api.metaVersion;
        // The JSON store has no scan left to compare with after a restart.
        if (!restarts || h.SFI_BACKEND === 'sqlite') {
          assert.match(stored(id).figmaSession.trackedFiles[0].warning, /^Figma file updated\./);
          assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        }
        await hydrate(id);
        await confirmAfterPoll(t, id, api, [photo, ...(photoOnly ? [] : ['41:1', '41:2'])]);
        checkScope(id, n, api);
      });
    }
  }

  // Figma documents one version number for /meta and the document. If they were
  // ever numbered apart, an unedited file would still be ready and package, but
  // every click would read it again.
  test(`P0 a document with a version number of its own: ${n ? page : full}`, async t => {
    const api = exportFixture();
    api.pages[0].images.length = 0;
    const photo = api.add(1, 'Photo');
    api.documentVersion = '900';
    const id = await create(api, n);
    await include(id);
    await hydrate(id);
    for (let i = 0; i < 2; i += 1) {
      await poll(id, api, 'ready');
      const start = api.requests.length;
      await hydrate(id);
      assert.deepEqual(api.requests.slice(start).map(r => r.kind).filter(kind => kind !== 'nodes'), ['meta', n ? 'page' : 'full', 'images']);
    }
    await confirmAfterPoll(t, id, api, [photo]);
    checkScope(id, n, api);
  });

  // Scan Now's version check can get that 404 too, or the file can be edited
  // around it. Its saved result then stands for the document it read.
  for (const limited of [false, true]) {
    for (const { scenario, edit, rewind, again, fallback = 200, after = 'ready' } of [
      { scenario: 'no edit' },
      { scenario: 'no edit, then Package with a 404', again: true },
      { scenario: 'no edit and no fallback', fallback: 500 },
      { scenario: 'edit before the fallback', edit: 'meta' },
      { scenario: 'edit before the fallback, then the older version', edit: 'meta', rewind: true, after: 'waiting' },
      { scenario: 'edit before the document', edit: 'depth' },
      { scenario: 'edit before the document, then the older version', edit: 'depth', rewind: true, after: 'waiting' },
      { scenario: 'edit before the document, then the older version and Package with a 404',
        edit: 'depth', rewind: true, again: true },
      { scenario: 'edit before the document and no fallback, then the older version',
        edit: 'depth', fallback: 500, rewind: true, after: 'waiting' },
      { scenario: 'edit during the download', edit: 'cdn', after: 'waiting' },
      { scenario: 'edit while the result waits', edit: 'wait', after: 'waiting' },
      { scenario: 'edit after it', edit: 'later', after: 'waiting' },
      { scenario: 'edit after it, then Package with a 404', edit: 'later', again: true },
    ]) {
      test(`P0 one 404 on Scan Now's version check: ${n ? page : full} ${scenario}${limited ? ' on a limited seat' : ''}`, async t => {
        t.after(() => clearRequestState());
        const api = exportFixture();
        api.pages[0].images.length = 0;
        const expected = [api.add(1, 'Photo')];
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        if (limited) projectStore().set('figmaRequestState', { rateLimitType: 'low' });
        // An open Review holds Scan Now's result back.
        const review = edit === 'wait' && await callIpcRaw('projects:prepare-package-review', id);
        expected.push(api.add(1, 'New photo'));
        api.advance();
        let edited = false;
        const change = () => {
          edited = true;
          expected.push(api.add(1, 'Later photo'));
          api.advance();
        };
        const missOnce = () => {
          const seen = new Set();
          // The reply was captured before this, so an edit here comes after it.
          api.intercept = ({ kind }) => {
            const first = !seen.has(kind);
            seen.add(kind);
            if (first && kind === edit && !edited) change();
            return kind === 'meta' && first ? 404 : kind === 'depth' ? fallback : 200;
          };
        };
        missOnce();
        const start = api.requests.length;
        const scan = manual(id);
        if (review) {
          await waitFor(() => pendingScan(id), 'the result did not wait for Review');
          assert.equal(versionRecord(id), undefined, 'nothing is saved yet');
          change();
          await callIpcRaw('projects:package-review-closed', id, review.token);
        }
        assert.equal((await scan).success, true);
        await idle(id);
        const kinds = api.requests.slice(start).map(r => r.kind);
        assert.deepEqual(kinds.slice(0, 3), ['meta', 'depth', n ? 'page' : 'full']);
        assert.equal(kinds.filter(kind => ['depth', 'page', 'full'].includes(kind)).length, 2, 'one document read');
        api.intercept = null;
        if (edit === 'later') change();
        if (rewind) {
          // The older version never had the later photo.
          api.rewind();
          api.pages[0].images.pop();
          api.pages[0].refs.pop();
          expected.pop();
        }
        if (again) {
          missOnce();
          const second = api.requests.length;
          assert.equal((await preScan(id)).error, undefined);
          await idle(id);
          const kinds = api.requests.slice(second).map(r => r.kind);
          if (!edit) assert.deepEqual(kinds, ['meta', 'depth'], 'it reuses the import');
          // The import is of the edit, and Figma names the version before it.
          if (rewind) assert.deepEqual(kinds.slice(0, 3), ['meta', 'depth', n ? 'page' : 'full'], 'it reads the document');
          api.intercept = null;
        }
        await poll(id, api, after); // one metadata request, nothing else
        const { warning } = stored(id).figmaSession.trackedFiles[0];
        if (after === 'waiting') {
          assert.match(warning, /^Figma file updated\. Use Scan Now in Settings to read it/);
          await hydrate(id);
        } else {
          assert.equal(warning ?? null, null);
        }
        await confirmAfterPoll(t, id, api, expected);
        checkScope(id, n, api);
      });
    }
  }

  // A result that is never saved whole stands for nothing.
  for (const { scenario, change, resume, keeps, fails } of [
    { scenario: 'reconnect', change: reconnect },
    { scenario: 'link change', change: relink },
    { scenario: 'scope change', change: id => setLink(id, n ? 0 : 1), resume: id => setLink(id, n) },
    { scenario: 'deletion', change: id => callIpcRaw('projects:delete', id) },
    // These two stop the scan. What was saved before still counts.
    { scenario: 'account change', change: h.bumpAccountGeneration, keeps: true },
    { scenario: 'pause', change: id => callIpcRaw('projects:pause', id), resume: id => callIpcRaw('projects:start-watching', id), keeps: true },
    { scenario: 'failed download', fails: 'cdn' },
    { scenario: 'rate limit', fails: 'images' },
    { scenario: 'refused save', fails: 'save' },
  ]) {
    for (const waits of fails ? [false] : [false, true]) {
      test(`P0 a 404 and Scan Now, not saved: ${n ? page : full} ${scenario}${waits ? ' while the result waits' : ''}`, async t => {
        const store = stateStore(), put = store.putFigmaScanState, download = gate();
        t.after(() => {
          store.putFigmaScanState = put;
          clearRequestState();
        });
        const api = exportFixture();
        api.pages[0].images.length = 0;
        const photo = api.add(1, 'Photo');
        const id = await create(api, n);
        await include(id);
        await hydrate(id);
        const missOnce = failing => {
          let asked = false, fetching = false;
          api.intercept = async ({ kind }) => {
            const first = kind === 'meta' && !asked;
            asked ||= first;
            if (kind === 'cdn' && change && !waits) {
              fetching = true;
              await download.promise;
            }
            return first ? 404 : kind !== failing ? 200 : kind === 'images' ? 429 : 500;
          };
          return () => fetching;
        };
        // An earlier Scan Now was saved, so there is a version to lose.
        missOnce();
        assert.equal((await manual(id)).success, true);
        await idle(id);
        assert.equal(versionRecord(id), '2');
        await poll(id, api);

        const review = waits && await callIpcRaw('projects:prepare-package-review', id);
        const added = api.add(1, 'New photo');
        api.advance();
        const fetching = missOnce(fails);
        if (fails === 'save') {
          store.putFigmaScanState = () => {
            store.putFigmaScanState = put;
            return false;
          };
        }
        const scan = manual(id).catch(() => null);
        try {
          if (change) {
            if (waits) await waitFor(() => pendingScan(id), 'the result did not wait for Review');
            else await waitFor(fetching, 'Scan Now never requested the photo');
            await change(id);
            assert.equal(versionRecord(id), keeps ? '2' : undefined);
            if (review) await callIpcRaw('projects:package-review-closed', id, review.token);
          }
        } finally {
          download.release();
        }
        await scan;
        await idle(id);
        api.intercept = null;
        if (change) assert.equal(versionRecord(id), keeps ? '2' : undefined);
        if (scenario === 'deletion') return;
        if (resume) await resume(id);
        await waitFor(() => scheduler.has(id), 'the project did not resume');
        await idle(id);
        if (fails === 'images') elapsed += 31000; // the wait Figma asked for
        if (!resume || keeps) {
          // Neither this version nor, once its import began, the one before.
          for (const turn of change ? [null] : [null, api.rewind, api.advance]) {
            turn?.();
            scheduler.resetBudget();
            scheduler.fire();
            await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
            assert.notEqual(await status(id), 'ready');
          }
        }
        await hydrate(id);
        await confirmAfterPoll(t, id, api, [photo, added]);
        checkScope(id, n, api);
      });
    }
  }

  // Scan Now can also start after Package has its document, and then waits for
  // Package. Its newer result counts, but only if its own row can be saved: not
  // after Package has saved one for a document it read itself.
  for (const { scenario, reuses, edit, after = 'waiting' } of [
    { scenario: 'edit before Scan Now', edit: 'before' },
    { scenario: 'edit while Scan Now waits', edit: 'waiting' },
    { scenario: 'no edit while Package reuses its document', reuses: true, after: 'ready' },
    { scenario: 'edit before Scan Now while Package reuses its document', reuses: true, edit: 'before', after: 'ready' },
    { scenario: 'edit while Scan Now waits and Package reuses its document', reuses: true, edit: 'waiting' },
  ]) {
    test(`P0 a 404 on Package, then Scan Now during it: ${n ? page : full} ${scenario}`, async t => {
      const picture = gate();
      t.after(() => clearRequestState());
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const expected = [api.add(1, 'Photo')];
      const id = await create(api, n);
      await include(id);
      await hydrate(id);
      expected.push(api.add(1, 'New photo'));
      api.advance();
      const change = () => {
        expected.push(api.add(1, 'Later photo'));
        api.advance();
      };
      if (reuses) {
        api.intercept = ({ kind }) => kind === 'meta' ? 404 : kind === 'cdn' ? 500 : 200;
        assert.ok((await preScan(id)).error);
        await idle(id);
      }
      let fetching = false;
      api.intercept = async ({ kind }) => {
        if (kind === 'meta') return 404;
        if (kind === 'cdn' && !fetching) {
          fetching = true;
          await picture.promise;
        }
        return 200;
      };
      const attempt = preScan(id);
      let scan;
      try {
        await waitFor(() => fetching, 'Package never requested the photo');
        if (edit === 'before') change();
        scan = manual(id);
        await waitFor(() => pendingScan(id), 'the result did not wait for Package');
        assert.equal(versionRecord(id), undefined, 'nothing is saved yet');
        if (edit === 'waiting') change();
      } finally {
        picture.release();
      }
      assert.equal((await attempt).error, undefined);
      await scan;
      await idle(id);
      api.intercept = null;
      await poll(id, api, after);
      if (after === 'waiting') await hydrate(id);
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // Only the file whose version check failed needs it, and each keeps its own.
  for (const { scenario, edit, fails, newer, rewind } of [
    { scenario: 'edit the file that got the 404', edit: 'a' },
    { scenario: 'edit the other file', edit: 'b' },
    { scenario: 'the other file does not finish', fails: true },
    { scenario: 'saved while a newer Scan Now has read an edit', newer: true },
    { scenario: 'saved while a newer Scan Now has read the older version', newer: true, rewind: true },
  ]) {
    test(`P0 one 404 on Scan Now beside a second file: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const { id, a, b } = await twoPhotoFiles(n);
      const statuses = async () => {
        scheduler.resetBudget();
        scheduler.fire();
        await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
        return (await callIpc('projects:get-asset-workspace', id)).trackedFigmaFiles.map(file => file.figmaScanStatus);
      };
      let asked = false;
      a.intercept = ({ kind }) => {
        const first = kind === 'meta' && !asked;
        asked ||= first;
        return first ? 404 : 200;
      };
      if (fails) b.intercept = ({ kind }) => kind === 'cdn' ? 500 : 200;
      let review;
      if (newer) {
        // Review needs both files read once, by an ordinary Scan Now.
        asked = true;
        assert.equal((await manual(id)).success, true);
        await idle(id);
        await hydrate(id);
        review = await callIpcRaw('projects:prepare-package-review', id);
        asked = false;
      }
      // One of the two results is of the edit, made after its fallback's reply
      // and before its document. Both fallbacks name version 2.
      const pages = newer && versions(a, true);
      const reads = edited => ({ kind }) => {
        if (kind === 'depth') pages.show(edited ? pages.newer : pages.older);
        return kind === 'meta' ? 404 : 200;
      };
      if (rewind) a.intercept = reads(true);
      assert.equal((await manual(id)).success, true);
      if (newer) {
        assert.ok(pendingScan(id), 'the first result did not wait for Review');
        assert.equal(versionRecord(id), undefined);
        const slow = gate(), [first, second] = rewind ? ['3', '2'] : ['2', '3'];
        if (rewind) pages.show(pages.older);
        a.intercept = reads(!rewind);
        // It keeps its own document while it still reads the other file.
        b.intercept = async ({ kind }) => {
          if (kind === (n ? 'page' : 'full')) await slow.promise;
          return kind === 'meta' ? 404 : 200;
        };
        const scan = manual(id);
        try {
          await waitFor(() => keptDocument(id)?.summary.version === second, 'the newer Scan Now kept no document');
          await callIpcRaw('projects:package-review-closed', id, review.token);
          await waitFor(() => !pendingScan(id), 'the first result was not saved');
          assert.equal(versionRecord(id), first);
        } finally {
          slow.release();
        }
        await scan;
        await idle(id);
        a.intercept = b.intercept = null;
        // The first saved its row after the newer one had looked at it.
        assert.equal(stored(id).files.length, 3, 'the later photo was added');
        assert.deepEqual(await statuses(), ['waiting', 'ready']);
        return;
      }
      await idle(id);
      if (fails) {
        assert.equal(versionRecord(id), undefined);
        assert.ok(!(await statuses()).includes('ready'));
        return;
      }
      assert.deepEqual(await statuses(), ['ready', 'ready']);
      const edited = edit === 'a' ? a : b;
      edited.add(1, 'Later photo');
      edited.advance();
      assert.deepEqual(await statuses(), edit === 'a' ? ['waiting', 'ready'] : ['ready', 'waiting']);
    });
  }

  // A project's first import is saved by its own release, not as a scan.
  for (const { scenario, edit, rewind, after = 'ready' } of [
    { scenario: 'no edit' },
    { scenario: 'edit before the document', edit: 'depth' },
    { scenario: 'edit before the document, then the older version', edit: 'depth', rewind: true, after: 'waiting' },
    { scenario: 'edit during the import', edit: 'images', after: 'waiting' },
    { scenario: 'edit after it', edit: 'later', after: 'waiting' },
  ]) {
    test(`P0 one 404 during the first import: ${n ? page : full} ${scenario}`, async t => {
      const api = exportFixture();
      api.pages[0].images.length = 0;
      const expected = [api.add(1, 'Photo')];
      let edited = false;
      const change = () => {
        edited = true;
        expected.push(api.add(1, 'Later photo'));
        api.advance();
      };
      let checked = false, asked = false;
      api.intercept = ({ kind }) => {
        if (!checked) { // saving the link looks the file up first
          checked = true;
          return 200;
        }
        if (kind === edit && !edited) change();
        const first = kind === 'meta' && !asked;
        asked ||= first;
        return first ? 404 : 200;
      };
      const id = await create(api, n);
      assert.deepEqual(api.requests.slice(1, 4).map(r => r.kind), ['meta', 'depth', n ? 'page' : 'full']);
      api.intercept = null;
      await include(id);
      if (edit === 'later') change();
      if (rewind) {
        api.rewind();
        api.pages[0].images.pop();
        api.pages[0].refs.pop();
        expected.pop();
      }
      await poll(id, api, after);
      await hydrate(id);
      await confirmAfterPoll(t, id, api, expected);
      checkScope(id, n, api);
    });
  }

  // That release can be refused, or lack a photo. Then it stands for nothing.
  for (const [scenario, change] of [
    ['reconnect', reconnect],
    ['link change', relink],
    ['account change', h.bumpAccountGeneration],
    ['pause', id => callIpcRaw('projects:pause', id)],
    ['deletion', id => callIpcRaw('projects:delete', id)],
    ['missing photo'],
    ['nothing wrong, on a limited seat'],
  ]) {
    test(`P0 a 404 during the first import by Scan Now: ${n ? page : full} ${scenario}`, async t => {
      t.after(() => clearRequestState());
      const map = gate(), api = exportFixture(), limited = scenario.endsWith('limited seat');
      api.pages[0].images.length = 0;
      const photos = [api.add(1, 'Photo'), api.add(1, 'Other photo')];
      connect(api);
      resetUsage();
      // On a limited seat a new project waits for Scan Now.
      projectStore().set('figmaRequestState', { rateLimitType: 'low' });
      const { id } = await callIpc('projects:create', 'Campaign', 'branding', n ? page : full, link(n || 1));
      await idle(id);
      assert.notEqual(h.sfi().classify(id), 'established');
      if (!limited) clearRequestState();
      if (scenario === 'missing photo') api.omitted = photos[1];
      let asked = false, reading = false;
      api.intercept = async ({ kind }) => {
        const first = kind === 'meta' && !asked;
        asked ||= first;
        if (kind === 'images') {
          reading = true;
          if (change) await map.promise;
        }
        return first ? 404 : 200;
      };
      const scan = manual(id).catch(() => null);
      try {
        await waitFor(() => reading, 'the import never requested its photos');
        await change?.(id);
      } finally {
        map.release();
      }
      await scan;
      await idle(id);
      api.intercept = null;
      if (!limited) {
        assert.equal(versionRecord(id), undefined);
        return;
      }
      await include(id);
      await poll(id, api);
      await hydrate(id);
      await confirmAfterPoll(t, id, api, photos);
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
        if (!photoOnly) assert.match(result.error, /could not securely retrieve/i);
        assert.equal((await callIpcRaw('projects:prepare-package-review', id)).token, undefined);
        api.intercept = null;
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

async function create(api, n) {
  connect(api);
  // Each independent fixture starts with a fresh synthetic account quota.
  // All reviews and packages within it use the normal entitlement checks.
  resetUsage();
  const project = await callIpc('projects:create', 'Campaign', 'branding', n ? page : full, link(n || 1));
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
