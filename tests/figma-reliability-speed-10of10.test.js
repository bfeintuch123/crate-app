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
const { busy, scheduler, resetUsage, stateStore, projectStore } = globalThis.__figmaReliability;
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
  // Advance only for server cooldowns. Timers, IPC and performance.now stay real.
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
        payload = { file: { name: doc.name, version: doc.version, last_touched_at: modified } };
      } else if (url.pathname === base && !url.searchParams.has('geometry')) {
        const depth = url.searchParams.get('depth');
        request.kind = depth === '1' ? 'depth' : ids ? 'page' : 'full';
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
  const api = { pages, assets, requests, unexpected, expected, fetch, add, edit, remove, clear, advance() { version++; } };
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

async function poll(id, api) {
  const start = api.requests.length;
  // A synthetic early timer fire has had no minute to refill its buckets.
  scheduler.resetBudget();
  scheduler.fire();
  assert.equal(scheduler.entry(id).running, true);
  await waitFor(() => !scheduler.entry(id).running, 'watcher poll did not settle');
  assert.deepEqual(api.requests.slice(start).map(r => r.kind), ['meta']);
  assert.equal(await status(id), 'ready');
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
    const expected = names(api, refs);
    exact(reviewed, expected, 'review inventory');
    const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name !== 'crate-provenance.json');
    exact(files.map(entry => entry.name), expected, 'package inventory');
    const hashes = new Map(refs.map(ref => [api.assets.get(ref).name + '.png', api.assets.get(ref).hash]));
    for (const entry of files) {
      assert.equal(sha(fs.readFileSync(path.join(entry.parentPath, entry.name))), hashes.get(entry.name), entry.name);
    }
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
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
  test(`B1 ${n ? page : full} keeps exports when fills take over and retires confirmed removals`, async () => {
    const api = exportFixture();
    const exports = ['41:1', '41:2'];
    const id = await create(api, n);
    const renders = () => api.requests.filter(r => r.kind === 'render').map(r => r.ids);
    assert.deepEqual(renders(), [exports.join(',')]);
    inventory(id, api, exports, { deferred: true, n });
    await include(id);
    await hydrate(id);
    inventory(id, api, exports, { n });
    const paths = stored(id).files.map(row => row.path);
    const rendered = renders();

    // Scan Now sees only the new fill. Both export-marked vectors still exist.
    const photo = api.add(1, 'Photo');
    api.advance();
    assert.equal((await manual(id)).success, true);
    await idle(id);
    inventory(id, api, [...exports, photo], { n });
    await checkPackage(id, api, [...exports, photo]);
    await callIpc('projects:start-watching', id);
    await idle(id);

    // Pre-package must still retire a removed fill while renders are skipped.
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
    assert.deepEqual(renders(), rendered, 'fill scans skipped the render endpoint');
    exact(downloads(api.requests), [...exports, photo, second], 'no export downloaded again');
    for (const file of paths) assert.ok(fs.existsSync(file), 'original render cache file survived');

    // Removing the last fill makes the export inventory authoritative again.
    assert.equal(api.remove(1), photo);
    assert.equal((await manual(id)).success, true);
    await idle(id);
    assert.equal(renders().at(-1), exports.join(','));
    inventory(id, api, exports, { n });
    for (const remaining of [['41:1'], []]) {
      api.pages[0].images.pop();
      api.advance();
      await hydrate(id);
      await idle(id);
      inventory(id, api, remaining, { n });
    }
    assert.deepEqual(renders().slice(rendered.length), ['41:1,41:2', '41:1']);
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
    // An empty review may still be issued. The transfer block applies to
    // Package itself, and no asset may appear in that review.
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.deepEqual(review.files || [], []);
    const output = path.join(h.TEST_HOME, 'blocked-output');
    const packaged = await callIpcRaw('projects:package', id, output, review.token);
    assert.match(packaged.error, /could not securely retrieve all Figma assets/i);
    assert.equal(fs.existsSync(output), false);
    if (review.token) await callIpcRaw('projects:package-review-closed', id, review.token);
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
