'use strict';

// Package hydration reliability: a bounded retry of a CDN 5xx or a reset
// connection (Package hydration only), and one URL refresh for an image ref
// whose freshly looked-up CDN URL expired.  The scans keep one request per
// download, and a render node is never rendered a second time.
// Only the account, desktop and HTTP are synthetic.
const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const { Readable } = require('node:stream');

const compile = Module.prototype._compile;
const mainPath = require.resolve('../main');
let h;
try {
  Module.prototype._compile = function (source, filename) {
    if (filename === mainPath) source += `
      globalThis.__figmaCdnRetry = {
        download: downloadFigmaAssetResult,
        ingest: downloadFigmaAssetsForIngest,
        hydrate: startOrJoinFigmaHydration,
        retryDelayMs: getFigmaCdnTransientRetryDelayMs,
        retryDelays: FIGMA_CDN_TRANSIENT_RETRY_DELAYS_MS,
        retryMinRemainingMs: FIGMA_CDN_TRANSIENT_RETRY_MIN_REMAINING_MS,
        isUrlExpired: isFigmaHydrationUrlExpired,
        clearUrls: clearFigmaDeferredUrlCache,
        logicalId: createLogicalFigmaFileId,
        concurrency: FIGMA_DOWNLOAD_CONCURRENCY,
      };`;
    return compile.call(this, source, filename);
  };
  h = require('./figma-sfi-harness');
} finally {
  Module.prototype._compile = compile;
}
const api = globalThis.__figmaCdnRetry;
delete globalThis.__figmaCdnRetry;
const { fetchBufferWithLimits, FigmaNetworkError, createByteBudget, FIGMA_NETWORK_LIMITS } = require('../parsers/figma-network');

const FILE_KEY = 'FA';
const pngBytes = label => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(`synthetic ${label}`)]);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test.afterEach(async () => {
  api.clearUrls();
  await h.resetSfiState();
});
test.after(() => h.cleanupHarness());

function response(status, bytes = Buffer.alloc(0)) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: Readable.from([bytes]),
    buffer: async () => bytes,
  };
}

function thrown(code, { name = 'Error', viaCause = false, message = null } = {}) {
  const error = new Error(message || `synthetic ${code} https://cdn.figma.test/secret?token=SECRET`);
  error.name = name;
  if (viaCause) error.cause = { code };
  else error.code = code;
  return error;
}

// One synthetic Figma: the image map, the render endpoint and the CDN.
// script(kind, key, attempt) returns a status, an Error to throw, or
// undefined for success.  Every request is recorded.
function server({ refs = {}, nodes = {}, script = () => undefined, cdnDelayMs = 0 } = {}) {
  const requests = [];
  const unexpected = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const attempts = new Map();
  let mapVersion = 0;
  async function fetch(rawUrl) {
    const url = new URL(rawUrl);
    let kind = null;
    let key = null;
    let payload = null;
    if (url.hostname === 'cdn.figma.test') {
      kind = 'cdn';
      key = url.pathname.slice(1);
      const [id] = key.split('/');
      payload = refs[id] || nodes[id] || null;
    } else if (url.hostname === 'api.figma.com' && url.pathname === `/v1/files/${FILE_KEY}/images`) {
      kind = 'images';
      key = 'map';
      mapVersion += 1;
      // Each lookup signs a new URL for the same content-addressed ref.
      payload = Buffer.from(JSON.stringify({ meta: { images: Object.fromEntries(Object.keys(refs)
        .filter(ref => !fake.omit.includes(ref))
        .map(ref => [ref, `https://cdn.figma.test/${ref}/v${mapVersion}.png`])) } }));
    } else if (url.hostname === 'api.figma.com' && url.pathname === `/v1/images/${FILE_KEY}`) {
      kind = 'render';
      key = url.searchParams.get('ids');
      mapVersion += 1;
      payload = Buffer.from(JSON.stringify({ images: Object.fromEntries(key.split(',')
        .filter(id => nodes[id]).map(id => [id, `https://cdn.figma.test/${id}/v${mapVersion}.png`])) }));
    }
    if (!kind || !payload) {
      unexpected.push(url.pathname);
      return response(404);
    }
    const counterKey = `${kind}:${kind === 'cdn' ? key.split('/')[0] : key}`;
    const attempt = (attempts.get(counterKey) || 0) + 1;
    attempts.set(counterKey, attempt);
    requests.push({ kind, key, attempt });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (kind === 'cdn' && cdnDelayMs > 0) await h.sleep(cdnDelayMs);
      const outcome = script(kind, kind === 'cdn' ? key.split('/')[0] : key, attempt, key);
      if (outcome instanceof Error) throw outcome;
      if (Number.isInteger(outcome) && outcome !== 200) return response(outcome, Buffer.from('{}'));
      return response(200, payload);
    } finally {
      inFlight -= 1;
    }
  }
  const fake = { fetch, requests, unexpected, omit: [], maxInFlight: () => maxInFlight };
  return fake;
}

async function projectWithDeferredRows(rows) {
  const project = await h.createSfiProject('CDN retry', FILE_KEY);
  h.setToken('fixture-only');
  const records = rows.map(({ ref = null, node = null, name }) => {
    const identity = ref || node;
    const dedupKey = `${FILE_KEY}:${identity}`;
    return {
      fileId: api.logicalId(dedupKey),
      path: null,
      name,
      ext: '',
      addedAt: Date.now(),
      source: 'figma-auto',
      figmaFileKey: FILE_KEY,
      figmaFileName: 'Synthetic File FA',
      figmaLayerName: name,
      figmaDetectedFormat: null,
      figmaBytesDeferred: true,
      figmaImageRef: ref,
      figmaNodeId: node || `9:${identity.length}`,
      figmaCacheStem: `Synthetic File FA_${name}`,
      figmaFallbackFormat: 'png',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
      figmaScopeMode: 'current-page',
      figmaAssetIdentity: identity,
      figmaAssetKey: identity,
      figmaAssetDedupKey: dedupKey,
      assetOrigin: 'existing',
    };
  });
  h.sfi().mutate(project.id, proj => {
    proj.files = [...(proj.files || []), ...records];
    return proj;
  });
  return { id: project.id, records };
}

async function runHydration(id, records) {
  const run = api.hydrate(id, records);
  assert.ok(run, 'hydration started');
  return run.finished.promise;
}

const storedRow = (id, identity) => h.readStoredProjectIndependently(id).files
  .find(row => row.figmaAssetIdentity === identity);
const count = (requests, kind, key = null) => requests
  .filter(r => r.kind === kind && (key == null || r.key.split('/')[0] === key)).length;

// ---------------------------------------------------------------------------
// The network layer: a reset connection is told apart, safely.

test('fetchBufferWithLimits marks only a reset or peer-closed connection, without its raw text', async () => {
  const cases = [
    [thrown('ECONNRESET'), true],
    [thrown('EPIPE'), true],
    [thrown('ECONNABORTED'), true],
    [thrown('ERR_SOCKET_CLOSED'), true],
    [thrown('ECONNRESET', { viaCause: true }), true],
    [thrown('EPIPE', { viaCause: true }), true],
    [thrown(undefined, { message: 'request to https://cdn.figma.test/x?token=SECRET failed, reason: socket hang up' }), true],
    [thrown('ETIMEDOUT'), false],
    [thrown('ENOTFOUND'), false],
    [thrown('EAI_AGAIN'), false],
    [thrown('CERT_HAS_EXPIRED'), false],
    [thrown('ERR_TLS_CERT_ALTNAME_INVALID'), false],
    [new Error('synthetic unknown failure'), false],
  ];
  for (const [error, reset] of cases) {
    await assert.rejects(
      fetchBufferWithLimits({ fetchImpl: async () => { throw error; }, url: 'https://cdn.figma.test/a.png', maxBytes: 1024 }),
      (rejected) => {
        assert.ok(rejected instanceof FigmaNetworkError);
        assert.equal(rejected.reason, 'request-failed');
        assert.equal(rejected.connectionReset === true, reset, String(error.code || error.message));
        assert.equal(rejected.message, 'Figma transfer failed.');
        assert.ok(!/SECRET|cdn\.figma|ECONN|EPIPE|socket/i.test(JSON.stringify({ ...rejected, message: rejected.message })));
        return true;
      }
    );
  }
  // A timeout (AbortError) stays a timeout, never a reset.
  await assert.rejects(
    fetchBufferWithLimits({ fetchImpl: async () => { throw thrown('ECONNRESET', { name: 'AbortError' }); }, url: 'https://cdn.figma.test/a.png', maxBytes: 1024 }),
    (rejected) => rejected.reason === 'timeout' && rejected.connectionReset === undefined
  );
});

test('the retry wait is bounded, jittered and never reaches the batch deadline', () => {
  assert.deepEqual([...api.retryDelays], [250, 750]);
  const now = 1_000_000;
  const roomy = { maxBytes: 100, usedBytes: 0, deadlineAt: now + 120_000 };
  assert.equal(api.retryDelayMs(0, roomy, () => 0, now), 250);
  assert.equal(api.retryDelayMs(0, roomy, () => 0.999, now), 374);
  assert.equal(api.retryDelayMs(1, roomy, () => 0, now), 750);
  assert.equal(api.retryDelayMs(1, roomy, () => 1, now), 1125);
  assert.equal(api.retryDelayMs(1, roomy, () => 7, now), 1125, 'a wild jitter sample is clamped');
  assert.equal(api.retryDelayMs(0, roomy, () => NaN, now), 250);
  assert.equal(api.retryDelayMs(2, roomy, () => 0, now), null, 'at most two retries');
  assert.equal(api.retryDelayMs(-1, roomy, () => 0, now), null);
  // The wait plus the minimum room must end before the deadline.
  const tight = { maxBytes: 100, usedBytes: 0, deadlineAt: now + 250 + api.retryMinRemainingMs };
  assert.equal(api.retryDelayMs(0, tight, () => 0, now), 250);
  assert.equal(api.retryDelayMs(0, tight, () => 0.5, now), null);
  assert.equal(api.retryDelayMs(0, { ...roomy, deadlineAt: now - 1 }, () => 0, now), null);
  assert.equal(api.retryDelayMs(0, { maxBytes: 100, usedBytes: 100, deadlineAt: now + 120_000 }, () => 0, now), null,
    'a spent byte budget is never retried');
});

// ---------------------------------------------------------------------------
// One download: which failures are retried, and only when hydration opts in.

async function downloadOnce(projectId, fake, options = {}, { budget = null, signal = null } = {}) {
  h.setFetchHandler(fake.fetch);
  return api.download(
    'https://cdn.figma.test/refA/v0.png',
    'Synthetic File FA_Hero',
    projectId,
    'png',
    budget,
    null,
    null,
    `${FILE_KEY}:refA`,
    signal,
    { isCurrent: () => true, ...options }
  );
}

test('hydration downloads recover from a CDN 502, 503 or reset connection on retry', async () => {
  const { id } = await projectWithDeferredRows([]);
  const bytes = pngBytes('refA');
  for (const fault of [502, 503, thrown('ECONNRESET'), thrown('EPIPE', { viaCause: true }), thrown('ERR_SOCKET_CLOSED')]) {
    const fake = server({ refs: { refA: bytes }, script: (kind, key, attempt) => attempt === 1 ? fault : undefined });
    const result = await downloadOnce(id, fake, { cdnTransientRetry: true });
    assert.ok(result.localPath, String(fault.code || fault));
    assert.equal(sha(fs.readFileSync(result.localPath)), sha(bytes));
    assert.equal(count(fake.requests, 'cdn'), 2, String(fault.code || fault));
  }
  const twice = server({ refs: { refA: bytes }, script: (kind, key, attempt) => attempt <= 2 ? 503 : undefined });
  assert.ok((await downloadOnce(id, twice, { cdnTransientRetry: true })).localPath);
  assert.equal(count(twice.requests, 'cdn'), 3);
});

test('persistent CDN 5xx or resets stop after two retries and fail cleanly', async () => {
  const { id } = await projectWithDeferredRows([]);
  for (const fault of [503, 500, 599, thrown('ECONNRESET')]) {
    const fake = server({ refs: { refA: pngBytes('refA') }, script: () => fault });
    const startedAt = Date.now();
    const result = await downloadOnce(id, fake, { cdnTransientRetry: true });
    assert.equal(result.localPath, undefined);
    assert.equal(result.failure, 'failed');
    if (typeof fault === 'number') assert.equal(result.status, fault);
    assert.equal(count(fake.requests, 'cdn'), 3, String(fault.code || fault));
    assert.ok(Date.now() - startedAt < 2500, 'two short waits at most');
  }
});

test('timeouts, 4xx, aborts, stale runs and a spent deadline are never retried', async () => {
  const { id } = await projectWithDeferredRows([]);
  const once = [
    [429, 'failed'], [403, 'expired'], [410, 'expired'], [404, 'failed'], [401, 'failed'], [400, 'failed'],
    [thrown('ETIMEDOUT', { name: 'AbortError' }), 'failed'],
    [thrown('ETIMEDOUT'), 'failed'],
    [thrown('ENOTFOUND'), 'failed'],
    [thrown('CERT_HAS_EXPIRED'), 'failed'],
  ];
  for (const [fault, failure] of once) {
    const fake = server({ refs: { refA: pngBytes('refA') }, script: () => fault });
    const result = await downloadOnce(id, fake, { cdnTransientRetry: true });
    assert.equal(result.failure, failure, String(fault.code || fault));
    assert.equal(count(fake.requests, 'cdn'), 1, String(fault.code || fault));
  }
  // The run went stale after the first answer.
  let current = true;
  const stale = server({ refs: { refA: pngBytes('refA') }, script: () => { current = false; return 503; } });
  assert.equal((await downloadOnce(id, stale, { cdnTransientRetry: true, isCurrent: () => current })).failure, 'failed');
  assert.equal(count(stale.requests, 'cdn'), 1);
  // The caller aborted during the wait: no further request, and no full wait.
  const controller = new AbortController();
  const aborted = server({ refs: { refA: pngBytes('refA') }, script: () => { setImmediate(() => controller.abort()); return 503; } });
  const startedAt = Date.now();
  const abortedResult = await downloadOnce(id, aborted, { cdnTransientRetry: true }, { signal: controller.signal });
  assert.equal(abortedResult.failure, 'failed');
  assert.equal(count(aborted.requests, 'cdn'), 1);
  assert.ok(Date.now() - startedAt < 200, 'the abort ends the wait');
  // An already aborted caller is never retried (the transport may still
  // dispatch its one request before the abort wins the race, as before).
  const gone = server({ refs: { refA: pngBytes('refA') }, script: () => 503 });
  const goneController = new AbortController();
  goneController.abort();
  assert.equal((await downloadOnce(id, gone, { cdnTransientRetry: true }, { signal: goneController.signal })).failure, 'failed');
  assert.ok(count(gone.requests, 'cdn') <= 1);
  // The batch deadline is too close for a wait and a request.
  for (const fault of [503, thrown('ECONNRESET')]) {
    const near = server({ refs: { refA: pngBytes('refA') }, script: () => fault });
    const budget = createByteBudget(FIGMA_NETWORK_LIMITS.assetOperationBytes, 600);
    await downloadOnce(id, near, { cdnTransientRetry: true }, { budget });
    assert.equal(count(near.requests, 'cdn'), 1, String(fault.code || fault));
  }
});

test('downloads that do not opt in (the scans) send one request on a 5xx or reset', async () => {
  const { id } = await projectWithDeferredRows([]);
  for (const fault of [502, 503, thrown('ECONNRESET')]) {
    const fake = server({ refs: { refA: pngBytes('refA') }, script: () => fault });
    assert.equal((await downloadOnce(id, fake)).failure, 'failed');
    assert.equal(count(fake.requests, 'cdn'), 1, String(fault.code || fault));
  }
});

test('downloadFigmaAssetsForIngest (scan path) does not retry a CDN 5xx or reset', async () => {
  const { id } = await projectWithDeferredRows([]);
  for (const fault of [502, 503, thrown('ECONNRESET')]) {
    const refs = { refS1: pngBytes('refS1'), refS2: pngBytes('refS2') };
    const fake = server({ refs, script: (kind, key, attempt) => kind === 'cdn' && attempt === 1 ? fault : undefined });
    h.setFetchHandler(fake.fetch);
    const assets = Object.keys(refs).map((ref, index) => h.sfiAsset(FILE_KEY, index, {
      imageRef: ref,
      url: `https://cdn.figma.test/${ref}/v0.png`,
      name: `Scan ${ref}`,
    }));
    const result = await api.ingest(id, { existingFigmaAssetKeys: new Set() }, assets, 'scan', null, null, {});
    assert.equal(result.complete, false, String(fault.code || fault));
    assert.equal(result.counts.failed, 2);
    assert.equal(count(fake.requests, 'cdn'), 2, 'one request per asset');
    assert.deepEqual(fake.unexpected, []);
  }
});

// ---------------------------------------------------------------------------
// Package hydration end to end (descriptor, prefetch, batches, refresh, write).

test('hydration recovers from CDN 502, 503 and resets without failing Package', async () => {
  const rows = ['refH1', 'refH2', 'refH3'].map(ref => ({ ref, name: `Hero ${ref}` }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const faults = { refH1: 502, refH2: 503, refH3: thrown('ECONNRESET') };
  const fake = server({ refs, script: (kind, key, attempt) => kind === 'cdn' && attempt === 1 ? faults[key] : undefined });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'hydrated', JSON.stringify(outcome));
  assert.equal(outcome.hydratedCount, 3);
  for (const ref of Object.keys(refs)) {
    const row = storedRow(id, ref);
    assert.equal(row.figmaBytesDeferred, undefined);
    assert.equal(sha(fs.readFileSync(row.path)), sha(refs[ref]));
    assert.equal(count(fake.requests, 'cdn', ref), 2);
  }
  assert.equal(count(fake.requests, 'images'), 1, 'one prefetch, no refresh');
  assert.deepEqual(fake.unexpected, []);
});

test('hydration fails cleanly after bounded retries of a persistent CDN 503 or reset', async () => {
  for (const fault of [503, thrown('ECONNRESET')]) {
    const rows = [{ ref: 'refP1', name: 'Persistent' }];
    const fake = server({ refs: { refP1: pngBytes('refP1') }, script: kind => kind === 'cdn' ? fault : undefined });
    h.setFetchHandler(fake.fetch);
    const { id, records } = await projectWithDeferredRows(rows);
    const outcome = await runHydration(id, records);
    assert.equal(outcome.kind, 'failed');
    assert.equal(outcome.reason, 'transfer-failed');
    assert.deepEqual(outcome.unavailableAssets, []);
    assert.equal(count(fake.requests, 'cdn'), 3, String(fault.code || fault));
    assert.equal(count(fake.requests, 'images'), 1);
    const row = storedRow(id, 'refP1');
    assert.equal(row.figmaBytesDeferred, true);
    assert.equal(row.figmaAssetUnavailable, undefined, 'a transient failure is never marked unavailable');
    await h.resetSfiState();
  }
});

test('hydration does not retry a CDN 429 or an ETIMEDOUT', async () => {
  for (const fault of [429, thrown('ETIMEDOUT', { name: 'AbortError' })]) {
    const fake = server({ refs: { refT1: pngBytes('refT1') }, script: kind => kind === 'cdn' ? fault : undefined });
    h.setFetchHandler(fake.fetch);
    const { id, records } = await projectWithDeferredRows([{ ref: 'refT1', name: 'No retry' }]);
    const outcome = await runHydration(id, records);
    assert.equal(outcome.kind, 'failed');
    assert.equal(count(fake.requests, 'cdn'), 1, String(fault.code || fault));
    assert.equal(count(fake.requests, 'images'), 1);
    await h.resetSfiState();
  }
});

test('a prefetched image ref whose URL expires gets one refresh for the same ref', async () => {
  for (const expiry of [403, 410]) {
    const bytes = pngBytes('refE1');
    // The first signed URL (v1) has expired; the refreshed one (v2) works.
    const fake = server({ refs: { refE1: bytes }, script: (kind, key, attempt, fullKey) => kind === 'cdn' && fullKey === 'refE1/v1.png' ? expiry : undefined });
    h.setFetchHandler(fake.fetch);
    const { id, records } = await projectWithDeferredRows([{ ref: 'refE1', name: 'Expiring' }]);
    const outcome = await runHydration(id, records);
    assert.equal(outcome.kind, 'hydrated', `${expiry}: ${JSON.stringify(outcome)}`);
    assert.equal(count(fake.requests, 'images'), 2, 'prefetch, then one refresh');
    assert.deepEqual(fake.requests.filter(r => r.kind === 'cdn').map(r => r.key), ['refE1/v1.png', 'refE1/v2.png']);
    const row = storedRow(id, 'refE1');
    assert.equal(row.figmaImageRef, 'refE1');
    assert.equal(row.figmaAssetDedupKey, `${FILE_KEY}:refE1`);
    assert.equal(sha(fs.readFileSync(row.path)), sha(bytes), 'the same content-addressed bytes');
    assert.equal(row.figmaAssetUnavailable, undefined);
    await h.resetSfiState();
  }
});

test('Package recovery shares one expiry map across batches without retiring omitted or unrelated photos', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => ({ ref: 'r' + i, name: 'Shot ' + i }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  refs.unselected = pngBytes('unselected');
  const fake = server({
    refs,
    script(kind, key, attempt, path) {
      // The initial response has already been built. Only the first link
      // for r26 works, and the next map omits it entirely.
      if (kind === 'images') fake.omit = ['r26'];
      if (kind === 'cdn' && key !== 'r26' && path.endsWith('/v1.png')) return key === 'r0' ? 410 : 403;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const result = await runHydration(id, records);
  assert.equal(result.kind, 'hydrated');
  assert.equal(result.hydratedCount, rows.length);
  assert.equal(count(fake.requests, 'images'), 2, 'initial lookup plus one file-wide recovery');
  assert.equal(count(fake.requests, 'cdn'), 51 + 25, 'only the first batch used stale links');
  assert.equal(count(fake.requests, 'cdn', 'unselected'), 0);
  assert.ok(fake.requests.some(r => r.key === 'r26/v1.png'));
  assert.ok(fake.requests.some(r => r.key === 'r50/v2.png'));
  for (const row of h.readStoredProjectIndependently(id).files) {
    assert.equal(sha(fs.readFileSync(row.path)), sha(refs[row.figmaImageRef]));
  }
});

test('Package recovery keeps working photo links when the shared image map fails', async () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({ ref: 'r' + i, name: 'Shot ' + i }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const fake = server({
    refs,
    script(kind, key, attempt) {
      if (kind === 'images' && attempt > 1) return 500;
      if (kind === 'cdn' && key === 'r0') return 403;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const result = await runHydration(id, records);
  assert.equal(result.reason, 'transfer-failed');
  assert.deepEqual(result.unavailableAssets, []);
  assert.equal(count(fake.requests, 'images'), 2);
  assert.equal(storedRow(id, 'r0').figmaBytesDeferred, true);
  assert.equal(sha(fs.readFileSync(storedRow(id, 'r25').path)), sha(refs.r25));
});

test('Package recovery falls back to a working original when a sibling replacement is rejected', async () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({ ref: 'r' + i, name: 'Shot ' + i }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const fake = server({
    refs,
    script(kind, key, attempt, path) {
      if (path === 'r0/v1.png') return 403;
      if (path === 'r25/v2.png') return 404;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  assert.equal((await runHydration(id, records)).kind, 'hydrated');
  assert.equal(count(fake.requests, 'images'), 2);
  assert.deepEqual(fake.requests.filter(r => r.key.startsWith('r25/')).map(r => r.key), ['r25/v2.png', 'r25/v1.png']);
  assert.equal(sha(fs.readFileSync(storedRow(id, 'r25').path)), sha(refs.r25));
});

test('Package recovery preserves the original link when a carried photo gets a second shared refresh', async () => {
  const rows = Array.from({ length: 27 }, (_, i) => ({ ref: 'r' + i, name: 'Shot ' + i }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const fake = server({
    refs,
    script(kind, key, attempt, path) {
      if (path === 'r0/v1.png') return 403; // Batch one supplies v2 to the remaining photos.
      if (path === 'r25/v2.png' || path === 'r25/v1.png') return 410; // Batch two requests v3.
      if (key !== 'r26') return;
      if (attempt === 1) return new FigmaNetworkError('aggregate-limit');
      // Only the original link works when the carried photo resumes.
      if (path === 'r26/v3.png' || path === 'r26/v2.png') return 403;
      if (path === 'r26/v4.png') return 410;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const result = await runHydration(id, records);
  const row = storedRow(id, 'r26');
  assert.equal(row.figmaAssetUnavailable, undefined);
  assert.equal(row.figmaBytesDeferred, undefined);
  assert.equal(result.kind, 'hydrated');
  assert.equal(result.hydratedCount, rows.length);
  assert.equal(count(fake.requests, 'images'), 3);
  const paths = fake.requests.filter(r => r.key.startsWith('r26/')).map(r => r.key);
  assert.deepEqual(paths, ['r26/v2.png', 'r26/v3.png', 'r26/v1.png']);
  assert.equal(sha(fs.readFileSync(row.path)), sha(refs.r26));
});

test('Package recovery gives photos one grouped refresh when both the shared and original links fail', async () => {
  const rows = Array.from({ length: 29 }, (_, i) => ({ ref: 'r' + i, name: 'Shot ' + i }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const originals = { r25: 410, r26: 403, r27: 410, r28: 404 };
  const fake = server({
    refs,
    script(kind, key, attempt, path) {
      if (path === 'r0/v1.png') return 410; // The first batch refreshes the map.
      if (kind !== 'cdn' || !originals[key]) return;
      if (path.endsWith('/v2.png')) return 403;
      if (path.endsWith('/v1.png')) return originals[key];
      if (key === 'r27' || key === 'r28') return 403; // Still transient on the last attempt.
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const result = await runHydration(id, records);
  assert.equal(result.reason, 'transfer-failed');
  assert.deepEqual(result.unavailableAssets, []);
  assert.equal(count(fake.requests, 'images'), 3, 'initial map and one refresh per affected batch');
  for (const ref of Object.keys(originals)) {
    const paths = fake.requests.filter(r => r.key.startsWith(ref + '/')).map(r => r.key);
    assert.deepEqual(paths, [2, 1, 3].map(v => ref + '/v' + v + '.png'));
    const row = storedRow(id, ref);
    assert.equal(row.figmaAssetUnavailable, undefined);
    if (ref === 'r27' || ref === 'r28') assert.equal(row.figmaBytesDeferred, true);
    else assert.equal(sha(fs.readFileSync(row.path)), sha(refs[ref]));
  }
});

test('a refreshed image ref URL that also fails 410 or 404 is unavailable, with no loop', async () => {
  for (const [first, second] of [[410, 410], [403, 404], [410, 404]]) {
    const fake = server({ refs: { refU1: pngBytes('refU1') }, script: (kind, key, attempt) => kind === 'cdn' ? (attempt === 1 ? first : second) : undefined });
    h.setFetchHandler(fake.fetch);
    const { id, records } = await projectWithDeferredRows([{ ref: 'refU1', name: 'Gone' }]);
    const outcome = await runHydration(id, records);
    assert.equal(outcome.kind, 'unavailable', `${first}/${second}`);
    assert.deepEqual(outcome.unavailableAssets, ['Gone']);
    assert.equal(count(fake.requests, 'images'), 2);
    assert.equal(count(fake.requests, 'cdn'), 2);
    assert.equal(storedRow(id, 'refU1').figmaAssetUnavailable, true);
    await h.resetSfiState();
  }
  // Refreshed URL still 403: a transient failure, never a second refresh.
  const fake = server({ refs: { refU2: pngBytes('refU2') }, script: kind => kind === 'cdn' ? 403 : undefined });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows([{ ref: 'refU2', name: 'Still expired' }]);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'failed');
  assert.equal(count(fake.requests, 'images'), 2);
  assert.equal(count(fake.requests, 'cdn'), 2);
  assert.equal(storedRow(id, 'refU2').figmaAssetUnavailable, undefined);
});

test('the refresh omitting the image ref marks it unavailable; a fresh 404 is unavailable without a refresh', async () => {
  const fake = server({ refs: { refO1: pngBytes('refO1') }, script: (kind, key, attempt) => kind === 'cdn' && attempt === 1 ? 403 : undefined });
  // The second image map (the refresh) no longer lists the ref.
  h.setFetchHandler(async (url, options) => {
    if (String(url).includes('/v1/files/')) fake.omit = count(fake.requests, 'images') >= 1 ? ['refO1'] : [];
    return fake.fetch(url, options);
  });
  const removed = await projectWithDeferredRows([{ ref: 'refO1', name: 'Removed' }]);
  const removedOutcome = await runHydration(removed.id, removed.records);
  assert.equal(removedOutcome.kind, 'unavailable');
  assert.deepEqual(removedOutcome.unavailableAssets, ['Removed']);
  assert.equal(count(fake.requests, 'images'), 2);
  assert.equal(count(fake.requests, 'cdn'), 1);
  assert.equal(storedRow(removed.id, 'refO1').figmaAssetUnavailable, true);
  await h.resetSfiState();

  const notFound = server({ refs: { refN1: pngBytes('refN1') }, script: kind => kind === 'cdn' ? 404 : undefined });
  h.setFetchHandler(notFound.fetch);
  const { id, records } = await projectWithDeferredRows([{ ref: 'refN1', name: 'Not found' }]);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'unavailable');
  assert.equal(count(notFound.requests, 'images'), 1, 'a fresh URL answering 404 is not refreshed');
  assert.equal(count(notFound.requests, 'cdn'), 1);
});

test('a render node is never rendered a second time after its prefetch', async () => {
  for (const [expiry, kind] of [[403, 'failed'], [410, 'unavailable'], [404, 'unavailable']]) {
    const fake = server({ nodes: { '41:1': pngBytes('41:1') }, script: (k) => k === 'cdn' ? expiry : undefined });
    h.setFetchHandler(fake.fetch);
    const { id, records } = await projectWithDeferredRows([{ node: '41:1', name: 'Logo' }]);
    const outcome = await runHydration(id, records);
    assert.equal(outcome.kind, kind, `${expiry}`);
    assert.equal(count(fake.requests, 'render'), 1, `${expiry}: one render lookup only`);
    assert.equal(count(fake.requests, 'images'), 0);
    assert.equal(count(fake.requests, 'cdn'), 1);
    await h.resetSfiState();
  }
  // A render node's CDN 5xx is still retried (the same URL, the same render).
  const fake = server({ nodes: { '41:2': pngBytes('41:2') }, script: (k, key, attempt) => k === 'cdn' && attempt === 1 ? 502 : undefined });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows([{ node: '41:2', name: 'Icon' }]);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'hydrated');
  assert.equal(count(fake.requests, 'render'), 1);
  assert.deepEqual(fake.requests.filter(r => r.kind === 'cdn').map(r => r.key), ['41:2/v1.png', '41:2/v1.png']);
});

test('the expiry rule: remembered URLs as before, fresh image refs on 403/410 only, render nodes never', () => {
  const expired = { failure: 'expired', status: 403 };
  const gone = { failure: 'expired', status: 410 };
  const missing = { failure: 'failed', status: 404 };
  const remembered = { imageRef: 'r', prefetched: false, refreshed: false };
  const fresh = { imageRef: 'r', prefetched: true, refreshed: false };
  const render = { imageRef: null, prefetched: true, refreshed: false };
  assert.equal(api.isUrlExpired(remembered, expired), true);
  assert.equal(api.isUrlExpired(remembered, gone), true);
  assert.equal(api.isUrlExpired(remembered, missing), true);
  assert.equal(api.isUrlExpired(fresh, expired), true);
  assert.equal(api.isUrlExpired(fresh, gone), true);
  assert.equal(api.isUrlExpired(fresh, missing), false);
  assert.equal(api.isUrlExpired(render, expired), false);
  assert.equal(api.isUrlExpired(render, gone), false);
  for (const item of [remembered, fresh]) {
    assert.equal(api.isUrlExpired({ ...item, refreshed: true }, expired), false, 'at most one refresh');
  }
  assert.equal(api.isUrlExpired(fresh, { failure: 'failed', status: 503 }), false);
  assert.equal(api.isUrlExpired(fresh, { failure: 'budget' }), false);
});

test('hydration keeps at most four downloads in flight while retrying', async () => {
  assert.equal(api.concurrency, 4);
  const rows = Array.from({ length: 12 }, (_, i) => ({ ref: `refC${i}`, name: `Concurrent ${i}` }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  const fake = server({
    refs,
    cdnDelayMs: 15,
    script: (kind, key, attempt) => kind === 'cdn' && attempt === 1 ? (key.endsWith('1') ? thrown('ECONNRESET') : 503) : undefined,
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'hydrated');
  assert.equal(outcome.hydratedCount, 12);
  assert.ok(fake.maxInFlight() <= 4, `max in flight ${fake.maxInFlight()}`);
  assert.equal(count(fake.requests, 'cdn'), 24);
  assert.equal(count(fake.requests, 'images'), 1);
});

// ---------------------------------------------------------------------------
// Follow-up round 1.  These run before the 429 test below: its rate-limit
// cooldown makes a later Figma link preflight refuse to create a project.

// B1: an explicit timeout, abort, DNS, TLS or other non-reset code wins
// over a reset code or "socket hang up" text anywhere in the error.
test('B1: an explicit non-reset classification is never a reset, and is never retried', async () => {
  const withCause = (outer, cause) => Object.assign(outer, { cause });
  const named = (name, message = 'synthetic') => Object.assign(new Error(message), { name });
  const cases = [
    ['ETIMEDOUT outer, ECONNRESET cause', withCause(thrown('ETIMEDOUT'), { code: 'ECONNRESET' })],
    ['ECONNRESET outer, ETIMEDOUT cause', withCause(thrown('ECONNRESET'), { code: 'ETIMEDOUT' })],
    ['nested AbortError', withCause(thrown('ECONNRESET'), named('AbortError'))],
    ['nested TimeoutError', withCause(new Error('request failed, reason: socket hang up'), named('TimeoutError'))],
    ['nested AbortError, codeless hang up', withCause(new Error('socket hang up'), named('AbortError'))],
    ['TLS code with hang up text', Object.assign(new Error('Client network socket disconnected before secure TLS connection was established: socket hang up'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })],
    ['TLS cause with hang up text', withCause(new Error('request failed, reason: socket hang up'), { code: 'CERT_HAS_EXPIRED' })],
    ['DNS code with hang up text', Object.assign(new Error('getaddrinfo ENOTFOUND cdn.figma.test: socket hang up'), { code: 'ENOTFOUND' })],
    ['DNS cause with hang up text', withCause(new Error('socket hang up'), { code: 'EAI_AGAIN' })],
    ['codeless TLS text', new Error('socket hang up during TLS handshake')],
    ['codeless timeout text', new Error('socket hang up after request timed out')],
    ['codeless DNS text', new Error('getaddrinfo failed: socket hang up')],
    ['numeric errno-style code', Object.assign(new Error('socket hang up'), { code: -110 })],
    // Delta review 2: a reset code whose message names a TLS failure, and a
    // codeless hang up whose cause names a timeout.
    ['reset code with TLS message', Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' })],
    ['codeless hang up with timeout cause', Object.assign(new Error('socket hang up'), { cause: new Error('request timed out') })],
  ];
  for (const [label, error] of cases) {
    await assert.rejects(
      fetchBufferWithLimits({ fetchImpl: async () => { throw error; }, url: 'https://cdn.figma.test/a.png', maxBytes: 1024 }),
      (rejected) => {
        assert.ok(rejected instanceof FigmaNetworkError, label);
        assert.notEqual(rejected.connectionReset, true, label);
        assert.equal(rejected.message === 'Figma transfer failed.' || rejected.message === 'Figma transfer timed out.', true, label);
        return true;
      }
    );
  }
  // A bare reset is still a reset, alone or with a reset cause.
  for (const error of [withCause(thrown('ECONNRESET'), { code: 'EPIPE' }), new Error('request failed, reason: socket hang up')]) {
    await assert.rejects(
      fetchBufferWithLimits({ fetchImpl: async () => { throw error; }, url: 'https://cdn.figma.test/a.png', maxBytes: 1024 }),
      (rejected) => rejected.connectionReset === true
    );
  }
  // Zero retries for every conflicting case in a Package hydration download.
  const { id } = await projectWithDeferredRows([]);
  for (const [label, error] of cases) {
    const fake = server({ refs: { refA: pngBytes('refA') }, script: () => error });
    const result = await downloadOnce(id, fake, { cdnTransientRetry: true });
    assert.equal(result.failure, 'failed', label);
    assert.equal(count(fake.requests, 'cdn'), 1, label);
  }
});

// B2: a 401 on a refresh in one batch is never followed by another
// authenticated request in a later batch, and finished work is kept.
test('B2: a rejected token is not sent again by a later hydration batch', async () => {
  const rows = Array.from({ length: 27 }, (_, i) => ({ ref: `refB${String(i).padStart(2, '0')}`, name: `Batch ${i}` }));
  const refs = Object.fromEntries(rows.map(row => [row.ref, pngBytes(row.ref)]));
  // Batch 1 (25 items): 24 download, refB24 expires.  Batch 2: refB25 and
  // refB26 expire too, so batch 2 would refresh if it were allowed.
  const expiring = new Set(['refB24', 'refB25', 'refB26']);
  const fake = server({
    refs,
    script: (kind, key, attempt) => {
      if (kind === 'cdn') return expiring.has(key) ? 403 : undefined;
      if (kind === 'images' && attempt >= 2) return 401;
      return undefined;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows(rows);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'transfer-failed');
  assert.deepEqual(outcome.unavailableAssets, []);
  const api401 = fake.requests.filter(r => r.kind === 'images' && r.attempt >= 2);
  assert.equal(api401.length, 1, 'exactly one rejected refresh request');
  assert.equal(count(fake.requests, 'images'), 2, 'the prefetch and the one rejected refresh');
  assert.equal(count(fake.requests, 'render'), 0);
  // Nothing authenticated after the 401.
  const rejectedAt = fake.requests.indexOf(api401[0]);
  assert.deepEqual(fake.requests.slice(rejectedAt + 1).filter(r => r.kind !== 'cdn'), []);
  // Batch 2's CDN downloads (no token) still ran.
  assert.equal(count(fake.requests, 'cdn', 'refB25'), 1);
  assert.equal(count(fake.requests, 'cdn', 'refB26'), 1);
  // The 24 completed downloads are committed; the three expired rows stay
  // deferred and are not marked unavailable.
  for (const row of rows) {
    const stored = storedRow(id, row.ref);
    if (expiring.has(row.ref)) {
      assert.equal(stored.figmaBytesDeferred, true, row.ref);
      assert.equal(stored.figmaAssetUnavailable, undefined, row.ref);
    } else {
      assert.equal(stored.figmaBytesDeferred, undefined, row.ref);
      assert.equal(sha(fs.readFileSync(stored.path)), sha(refs[row.ref]), row.ref);
    }
  }
  assert.deepEqual(fake.unexpected, []);
});

test('a rate-limited refresh is not retried and leaves the asset for a later Package', async () => {
  const fake = server({
    refs: { refR1: pngBytes('refR1') },
    script: (kind, key, attempt) => {
      if (kind === 'cdn') return 403;
      if (kind === 'images' && attempt === 2) return 429;
      return undefined;
    },
  });
  h.setFetchHandler(fake.fetch);
  const { id, records } = await projectWithDeferredRows([{ ref: 'refR1', name: 'Rate limited' }]);
  const outcome = await runHydration(id, records);
  assert.equal(outcome.kind, 'failed');
  assert.equal(count(fake.requests, 'images'), 2, 'the 429 refresh is sent once');
  assert.equal(count(fake.requests, 'cdn'), 1, 'no download after a rejected refresh');
  assert.equal(storedRow(id, 'refR1').figmaAssetUnavailable, undefined);
});
