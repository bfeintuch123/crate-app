'use strict';

const FIGMA_NETWORK_LIMITS = Object.freeze({
  requestTimeoutMs: 30_000,
  apiOperationTimeoutMs: 120_000,
  assetOperationTimeoutMs: 120_000,
  apiResponseBytes: 128 * 1024 * 1024,
  apiOperationBytes: 512 * 1024 * 1024,
  assetResponseBytes: 100 * 1024 * 1024,
  assetOperationBytes: 1024 * 1024 * 1024,
  apiRedirects: 0,
  assetRedirects: 5,
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SAFE_MESSAGES = Object.freeze({
  'aggregate-limit': 'Figma transfer exceeded the scan safety limit.',
  'insecure-url': 'Figma transfer blocked an insecure address.',
  'invalid-response': 'Figma transfer returned an invalid response.',
  'redirect-limit': 'Figma transfer exceeded the redirect safety limit.',
  'request-failed': 'Figma transfer failed.',
  'response-too-large': 'Figma transfer exceeded the response safety limit.',
  timeout: 'Figma transfer timed out.',
});

const trackedOperationBySignal = new WeakMap();

// Tracks every request sent with one caller signal, so the caller can tell
// when the last of them has really settled (a fetch can ignore its abort).
// The settlement resolves once the caller has finalized AND every request it
// started has settled.
function trackFigmaNetworkOperation(signal) {
  if (!signal || typeof signal !== 'object') return Promise.resolve();
  let resolveSettlement;
  const settlement = new Promise(resolve => { resolveSettlement = resolve; });
  trackedOperationBySignal.set(signal, {
    pending: 0,
    finalized: false,
    resolveSettlement,
  });
  return settlement;
}

// A child signal (for example one a request makes to stop itself early)
// counts its requests against its parent's tracker (PR-5 fix round 1,
// Neon B1): every request a tracked caller causes is tracked.
const trackedSignalParents = new WeakMap();

function linkTrackedFigmaNetworkSignal(childSignal, parentSignal) {
  if (!childSignal || typeof childSignal !== 'object' || !parentSignal || typeof parentSignal !== 'object') return;
  if (childSignal === parentSignal) return;
  trackedSignalParents.set(childSignal, trackedSignalParents.get(parentSignal) || parentSignal);
}

function trackedSignalKey(signal) {
  return (signal && trackedSignalParents.get(signal)) || signal;
}

function resolveTrackedFigmaNetworkOperationIfDone(signal, tracker) {
  if (!tracker.finalized || tracker.pending > 0) return;
  tracker.resolveSettlement();
  if (trackedOperationBySignal.get(signal) === tracker) trackedOperationBySignal.delete(signal);
}

function finalizeFigmaNetworkOperationTracking(signal) {
  const tracker = signal && typeof signal === 'object'
    ? trackedOperationBySignal.get(signal)
    : null;
  if (!tracker) return;
  tracker.finalized = true;
  resolveTrackedFigmaNetworkOperationIfDone(signal, tracker);
}

// Registers one request; returns its settle function (a no-op when untracked).
function beginTrackedFigmaNetworkRequest(requestSignal) {
  const signal = trackedSignalKey(requestSignal);
  const tracker = signal == null ? null : trackedOperationBySignal.get(signal);
  if (!tracker) return () => {};
  tracker.pending += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    tracker.pending -= 1;
    resolveTrackedFigmaNetworkOperationIfDone(signal, tracker);
  };
}

const SIZE_BUCKETS = Object.freeze([
  [2 * 1024 * 1024 * 1024, 'over-2gb'],
  [512 * 1024 * 1024, 'over-512mb'],
  [128 * 1024 * 1024, 'over-128mb'],
]);

function declaredSizeBucket(bytes) {
  if (!Number.isSafeInteger(bytes)) return null;
  for (const [threshold, bucket] of SIZE_BUCKETS) {
    if (bytes > threshold) return bucket;
  }
  return null;
}

// Counts-only facts about why a size limit fired.  They never include a URL,
// a header value or any part of the body.
function responseSizeFacts(response, limitSource) {
  const encoding = getHeader(response, 'content-encoding');
  return Object.freeze({
    limitSource: limitSource === 'declared' ? 'declared' : 'read',
    declaredBucket: declaredSizeBucket(parseContentLength(response)),
    compressed: typeof encoding === 'string' && encoding.trim() !== '' && encoding.trim().toLowerCase() !== 'identity',
  });
}

class FigmaNetworkError extends Error {
  constructor(reason, details = null) {
    super(SAFE_MESSAGES[reason] || 'Figma transfer failed.');
    this.name = 'FigmaNetworkError';
    this.reason = reason || 'request-failed';
    this._crateFigmaNetworkSafe = true;
    if (details && details.sizeFacts) this.sizeFacts = details.sizeFacts;
    // A boolean only: the connection was reset or closed by the peer.  The
    // raw error, its code and its message are never kept.
    if (details && details.connectionReset === true) this.connectionReset = true;
  }
}

// Errors that mean the peer reset or closed the connection mid-request.  A
// timeout (ETIMEDOUT, an abort), a DNS or TLS failure or any other error is
// not one of them.
const CONNECTION_RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_SOCKET_CLOSED']);
const NON_RESET_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);
const NON_RESET_MESSAGE = /\b(?:abort(?:ed)?|time(?:d)?[ -]?out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|getaddrinfo|dns|tls|ssl|certificate|cert)\b/i;

function hasErrorCode(candidate) {
  return candidate.code !== undefined && candidate.code !== null && candidate.code !== '';
}

// An explicit classification that is not a reset (an abort or timeout name,
// any error code other than a reset code, or a message that names a timeout,
// abort, DNS or TLS failure) wins over everything else, on the error and on
// its cause.  The "socket hang up" text counts only when neither carries a
// code.
function isConnectionResetError(error) {
  if (!error || typeof error !== 'object') return false;
  const candidates = [error, error.cause].filter(candidate => candidate && typeof candidate === 'object');
  for (const candidate of candidates) {
    if (NON_RESET_ERROR_NAMES.has(candidate.name)) return false;
    if (hasErrorCode(candidate) && !(typeof candidate.code === 'string' && CONNECTION_RESET_CODES.has(candidate.code))) {
      return false;
    }
    if (typeof candidate.message === 'string' && NON_RESET_MESSAGE.test(candidate.message)) return false;
  }
  if (candidates.some(hasErrorCode)) return true;
  return typeof error.message === 'string' && /\bsocket hang up\b/i.test(error.message);
}

function createByteBudget(maxBytes, timeoutMs = null) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('Figma byte budget must be a positive safe integer.');
  }
  if (timeoutMs != null && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new TypeError('Figma operation timeout must be a positive safe integer.');
  }
  return {
    maxBytes,
    usedBytes: 0,
    deadlineAt: timeoutMs == null ? null : Date.now() + timeoutMs,
  };
}

function ensureBudget(budget, fallbackMaxBytes) {
  if (!budget) return createByteBudget(fallbackMaxBytes);
  if (
    !Number.isSafeInteger(budget.maxBytes) || budget.maxBytes <= 0 ||
    !Number.isSafeInteger(budget.usedBytes) || budget.usedBytes < 0 ||
    (budget.deadlineAt != null && (!Number.isSafeInteger(budget.deadlineAt) || budget.deadlineAt <= 0))
  ) {
    throw new TypeError('Figma byte budget is invalid.');
  }
  return budget;
}

function assertHttpsUrl(rawUrl, baseUrl = null) {
  let parsed;
  try {
    parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
  } catch (_) {
    throw new FigmaNetworkError('insecure-url');
  }
  if (parsed.protocol !== 'https:') throw new FigmaNetworkError('insecure-url');
  if (parsed.username || parsed.password) throw new FigmaNetworkError('insecure-url');
  return parsed.toString();
}

function getHeader(response, name) {
  if (!response || !response.headers) return null;
  if (typeof response.headers.get === 'function') return response.headers.get(name);
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) {
    if (String(key).toLowerCase() === target) return value;
  }
  return null;
}

function parseContentLength(response) {
  const rawValue = getHeader(response, 'content-length');
  if (rawValue == null || rawValue === '') return null;
  const text = String(rawValue).trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function destroyResponseBody(response) {
  const body = response && response.body;
  if (body && typeof body.destroy === 'function' && !body.destroyed) body.destroy();
  if (body && typeof body.cancel === 'function') {
    Promise.resolve(body.cancel()).catch(() => {});
  }
}

function accountChunk(chunkLength, responseBytes, maxBytes, budget) {
  const nextResponseBytes = responseBytes + chunkLength;
  if (nextResponseBytes > maxBytes) throw new FigmaNetworkError('response-too-large');
  const nextUsedBytes = budget.usedBytes + chunkLength;
  if (nextUsedBytes > budget.maxBytes) throw new FigmaNetworkError('aggregate-limit');
  budget.usedBytes = nextUsedBytes;
  return nextResponseBytes;
}

function remainingOperationMs(budget) {
  if (budget.deadlineAt == null) return null;
  return budget.deadlineAt - Date.now();
}

function assertBudgetAvailable(budget) {
  if (budget.usedBytes >= budget.maxBytes) throw new FigmaNetworkError('aggregate-limit');
  const remainingMs = remainingOperationMs(budget);
  if (remainingMs != null && remainingMs <= 0) throw new FigmaNetworkError('timeout');
  return remainingMs;
}

function withSizeFacts(error, response, limitSource) {
  if (
    error && error._crateFigmaNetworkSafe && !error.sizeFacts &&
    (error.reason === 'response-too-large' || error.reason === 'aggregate-limit')
  ) {
    error.sizeFacts = responseSizeFacts(response, limitSource);
  }
  return error;
}

async function readBoundedBody(response, maxBytes, budget) {
  const contentLength = parseContentLength(response);
  if (contentLength != null) {
    if (contentLength > maxBytes) {
      destroyResponseBody(response);
      throw new FigmaNetworkError('response-too-large', { sizeFacts: responseSizeFacts(response, 'declared') });
    }
    if (budget.usedBytes + contentLength > budget.maxBytes) {
      destroyResponseBody(response);
      throw new FigmaNetworkError('aggregate-limit', { sizeFacts: responseSizeFacts(response, 'declared') });
    }
  }

  const body = response && response.body;
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let responseBytes = 0;
    try {
      for await (const value of body) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        responseBytes = accountChunk(chunk.length, responseBytes, maxBytes, budget);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, responseBytes);
    } catch (error) {
      destroyResponseBody(response);
      throw withSizeFacts(error, response, 'read');
    }
  }

  let buffer;
  if (response && typeof response.buffer === 'function') {
    buffer = await response.buffer();
  } else if (response && typeof response.arrayBuffer === 'function') {
    buffer = Buffer.from(await response.arrayBuffer());
  } else {
    throw new FigmaNetworkError('invalid-response');
  }

  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  try {
    accountChunk(buffer.length, 0, maxBytes, budget);
  } catch (error) {
    throw withSizeFacts(error, response, 'read');
  }
  return buffer;
}

// Reads at most maxBytes of a non-success body, then releases the response.
// The caller only keyword-matches it; it is never logged or stored.
async function readBoundedErrorBody(response, maxBytes) {
  const body = response && response.body;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    destroyResponseBody(response);
    return null;
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const value of body) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const room = maxBytes - total;
      if (room <= 0) break;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(kept);
      total += kept.length;
      if (total >= maxBytes) break;
    }
  } catch (_) {
    // A failed error body is treated as no body.
  } finally {
    destroyResponseBody(response);
  }
  return Buffer.concat(chunks, total);
}

async function fetchBufferWithLimits({
  fetchImpl,
  url,
  headers = undefined,
  signal = undefined,
  timeoutMs = FIGMA_NETWORK_LIMITS.requestTimeoutMs,
  maxBytes,
  budget = null,
  maxRedirects = 0,
  errorBodyBytes = 0,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Figma fetch implementation is required.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('Figma timeout is invalid.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('Figma response limit is invalid.');
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) throw new TypeError('Figma redirect limit is invalid.');
  if (!Number.isSafeInteger(errorBodyBytes) || errorBodyBytes < 0 || errorBodyBytes > 64 * 1024) {
    throw new TypeError('Figma error body limit is invalid.');
  }

  const byteBudget = ensureBudget(budget, maxBytes);
  const remainingMs = assertBudgetAvailable(byteBudget);
  const effectiveTimeoutMs = remainingMs == null ? timeoutMs : Math.min(timeoutMs, remainingMs);
  const controller = new AbortController();
  let activeResponse = null;
  let timeoutId;
  let callerAbortReject = null;
  const callerAbort = signal == null
    ? null
    : new Promise((_, reject) => {
      callerAbortReject = () => reject(new FigmaNetworkError('timeout'));
    });
  const abortFromCaller = () => {
    controller.abort();
    destroyResponseBody(activeResponse);
    if (callerAbortReject) {
      callerAbortReject();
      callerAbortReject = null;
    }
  };

  if (signal != null) {
    if (
      typeof signal !== 'object' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function' ||
      typeof signal.aborted !== 'boolean'
    ) {
      throw new TypeError('Figma abort signal is invalid.');
    }
    if (signal.aborted) abortFromCaller();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  const settleTrackedRequest = beginTrackedFigmaNetworkRequest(signal);

  const operation = (async () => {
    let currentUrl = assertHttpsUrl(url);
    for (let redirects = 0; ; redirects += 1) {
      assertBudgetAvailable(byteBudget);
      const response = await fetchImpl(currentUrl, {
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      activeResponse = response;
      if (!response || !Number.isInteger(response.status)) {
        throw new FigmaNetworkError('invalid-response');
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        if (redirects >= maxRedirects) {
          destroyResponseBody(response);
          throw new FigmaNetworkError('redirect-limit');
        }
        const location = getHeader(response, 'location');
        if (!location) {
          destroyResponseBody(response);
          throw new FigmaNetworkError('invalid-response');
        }
        try {
          currentUrl = assertHttpsUrl(location, currentUrl);
        } finally {
          destroyResponseBody(response);
        }
        continue;
      }

      if (!response.ok) {
        if (errorBodyBytes > 0 && response.status === 400) {
          const errorBody = await readBoundedErrorBody(response, errorBodyBytes);
          activeResponse = null;
          return { response, buffer: null, errorBody };
        }
        destroyResponseBody(response);
        return { response, buffer: null };
      }
      const buffer = await readBoundedBody(response, maxBytes, byteBudget);
      activeResponse = null;
      return { response, buffer };
    }
  })();
  operation.then(settleTrackedRequest, settleTrackedRequest);

  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      destroyResponseBody(activeResponse);
      reject(new FigmaNetworkError('timeout'));
    }, effectiveTimeoutMs);
  });

  try {
    const races = [operation, timeout];
    if (callerAbort) races.push(callerAbort);
    return await Promise.race(races);
  } catch (error) {
    if (error && error._crateFigmaNetworkSafe) throw error;
    if (error && error.name === 'AbortError') throw new FigmaNetworkError('timeout');
    if (isConnectionResetError(error)) throw new FigmaNetworkError('request-failed', { connectionReset: true });
    throw new FigmaNetworkError('request-failed');
  } finally {
    clearTimeout(timeoutId);
    callerAbortReject = null;
    if (signal != null) signal.removeEventListener('abort', abortFromCaller);
  }
}

const FIGMA_STREAM_LIMITS = Object.freeze({
  firstByteTimeoutMs: 60_000,
  stallTimeoutMs: 30_000,
  maxDecodedBytes: 2 * 1024 * 1024 * 1024,
});

// Streams a response body to onChunk without buffering it.  Limits: the
// first byte within firstByteTimeoutMs, no gap longer than stallTimeoutMs,
// and at most maxDecodedBytes of decoded body (the fuse).  Time spent in
// onChunk (the reader applying backpressure) is not counted as a stall.
// Non-success responses are returned like fetchBufferWithLimits, with an
// optional bounded 400 body.
async function fetchStreamWithLimits({
  fetchImpl,
  url,
  headers = undefined,
  signal = undefined,
  firstByteTimeoutMs = FIGMA_STREAM_LIMITS.firstByteTimeoutMs,
  stallTimeoutMs = FIGMA_STREAM_LIMITS.stallTimeoutMs,
  maxDecodedBytes = FIGMA_STREAM_LIMITS.maxDecodedBytes,
  deadlineAt = null,
  errorBodyBytes = 0,
  onChunk,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Figma fetch implementation is required.');
  if (typeof onChunk !== 'function') throw new TypeError('Figma stream consumer is required.');
  for (const value of [firstByteTimeoutMs, stallTimeoutMs, maxDecodedBytes]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Figma stream limit is invalid.');
  }
  if (deadlineAt != null && !Number.isSafeInteger(deadlineAt)) throw new TypeError('Figma stream deadline is invalid.');
  if (!Number.isSafeInteger(errorBodyBytes) || errorBodyBytes < 0 || errorBodyBytes > 64 * 1024) {
    throw new TypeError('Figma error body limit is invalid.');
  }

  const controller = new AbortController();
  let activeResponse = null;
  let callerAborted = false;
  let rejectOnAbort = null;
  // The steps are serial. Racing one pending promise on every step would
  // keep every race result (including each chunk) alive until the end.
  const raceWithAbort = (...promises) => {
    if (signal != null) {
      promises.push(new Promise((_, reject) => {
        rejectOnAbort = reject;
        // A step such as onChunk can abort before it returns its promise.
        if (callerAborted) reject(new FigmaNetworkError('timeout'));
      }));
    }
    return Promise.race(promises);
  };
  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
    destroyResponseBody(activeResponse);
    rejectOnAbort?.(new FigmaNetworkError('timeout'));
  };
  if (signal != null) {
    if (typeof signal !== 'object' || typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean') {
      throw new TypeError('Figma abort signal is invalid.');
    }
    if (signal.aborted) onCallerAbort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  // Races one step against a timer; a timeout aborts the transfer.
  const withTimer = (promise, timeoutMs) => {
    // The raced promise may reject after the timer wins (for example with
    // AbortError); that rejection is expected and must not go unhandled.
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    let timer;
    const remaining = deadlineAt == null ? timeoutMs : Math.min(timeoutMs, deadlineAt - Date.now());
    if (remaining <= 0) {
      controller.abort();
      destroyResponseBody(activeResponse);
      return Promise.reject(new FigmaNetworkError('timeout'));
    }
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        destroyResponseBody(activeResponse);
        reject(new FigmaNetworkError('timeout'));
      }, remaining);
    });
    return raceWithAbort(promise, timeout).finally(() => clearTimeout(timer));
  };

  // A caller tracking its signal learns when this request has really
  // settled: the fetch itself (which may ignore the abort) and this call.
  const settleTrackedRequest = beginTrackedFigmaNetworkRequest(signal);
  let fetchSettled = true;
  let callSettled = false;
  const settleIfDone = () => { if (fetchSettled && callSettled) settleTrackedRequest(); };
  try {
    if (callerAborted) throw new FigmaNetworkError('timeout');
    if (deadlineAt != null && Date.now() >= deadlineAt) throw new FigmaNetworkError('timeout');
    const currentUrl = assertHttpsUrl(url);
    const firstByteStartedAt = Date.now();
    fetchSettled = false;
    let fetchPromise;
    try {
      fetchPromise = Promise.resolve(fetchImpl(currentUrl, {
        headers,
        redirect: 'manual',
        signal: controller.signal,
      }));
    } catch (error) {
      fetchPromise = Promise.reject(error);
    }
    fetchPromise.then(
      () => { fetchSettled = true; settleIfDone(); },
      () => { fetchSettled = true; settleIfDone(); }
    );
    const response = await withTimer(fetchPromise, firstByteTimeoutMs);
    activeResponse = response;
    if (!response || !Number.isInteger(response.status)) throw new FigmaNetworkError('invalid-response');
    if (REDIRECT_STATUSES.has(response.status)) {
      destroyResponseBody(response);
      throw new FigmaNetworkError('redirect-limit');
    }
    if (!response.ok) {
      if (errorBodyBytes > 0 && response.status === 400) {
        const errorBody = await withTimer(readBoundedErrorBody(response, errorBodyBytes), stallTimeoutMs);
        activeResponse = null;
        return { response, bytes: 0, errorBody };
      }
      destroyResponseBody(response);
      return { response, bytes: 0 };
    }

    const contentLength = parseContentLength(response);
    if (contentLength != null && contentLength > maxDecodedBytes && !getHeader(response, 'content-encoding')) {
      destroyResponseBody(response);
      throw new FigmaNetworkError('response-too-large', { sizeFacts: responseSizeFacts(response, 'declared') });
    }
    const body = response.body;
    if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
      // A response without a readable body stream is read whole, under the
      // same first-byte limit and fuse, and handed over as one chunk.
      // Without a stream the whole body is in memory at once, so the
      // buffered response cap applies, not the streaming fuse.
      const wholeLimit = Math.min(maxDecodedBytes, FIGMA_NETWORK_LIMITS.apiResponseBytes);
      const declared = parseContentLength(response);
      if (declared != null && declared > wholeLimit) {
        destroyResponseBody(response);
        throw new FigmaNetworkError('response-too-large', { sizeFacts: responseSizeFacts(response, 'declared') });
      }
      let whole;
      if (typeof response.buffer === 'function') whole = await withTimer(response.buffer(), firstByteTimeoutMs);
      else if (typeof response.arrayBuffer === 'function') whole = Buffer.from(await withTimer(response.arrayBuffer(), firstByteTimeoutMs));
      else throw new FigmaNetworkError('invalid-response');
      if (!Buffer.isBuffer(whole)) whole = Buffer.from(whole);
      if (whole.length > wholeLimit) {
        throw new FigmaNetworkError('response-too-large', { sizeFacts: responseSizeFacts(response, 'read') });
      }
      if (whole.length > 0) {
        if (callerAborted) throw new FigmaNetworkError('timeout');
        // An abort also interrupts a consumer that is applying backpressure.
        await raceWithAbort(onChunk(whole));
        if (callerAborted) throw new FigmaNetworkError('timeout');
      }
      activeResponse = null;
      return { response, bytes: whole.length };
    }
    const iterator = body[Symbol.asyncIterator]();
    let bytes = 0;
    let first = true;
    for (;;) {
      const waitMs = first
        ? Math.max(1, firstByteTimeoutMs - (Date.now() - firstByteStartedAt))
        : stallTimeoutMs;
      const next = await withTimer(iterator.next(), waitMs);
      first = false;
      if (next.done) break;
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      bytes += chunk.length;
      if (bytes > maxDecodedBytes) {
        controller.abort();
        destroyResponseBody(response);
        throw new FigmaNetworkError('response-too-large', { sizeFacts: responseSizeFacts(response, 'read') });
      }
      if (callerAborted) throw new FigmaNetworkError('timeout');
      // An abort also interrupts a consumer that is applying backpressure.
      await raceWithAbort(onChunk(chunk));
      if (callerAborted) throw new FigmaNetworkError('timeout');
    }
    // A body destroyed by an abort can end "cleanly"; it is still an abort.
    if (callerAborted) throw new FigmaNetworkError('timeout');
    activeResponse = null;
    return { response, bytes };
  } catch (error) {
    // Any failure (a reader error from onChunk, the fuse, a timeout) closes
    // the connection, not just the body.
    controller.abort();
    destroyResponseBody(activeResponse);
    if (callerAborted) {
      const aborted = new FigmaNetworkError('timeout');
      aborted.aborted = true;
      throw aborted;
    }
    if (error && error._crateFigmaNetworkSafe) throw error;
    if (error && error.name === 'AbortError') throw new FigmaNetworkError('timeout');
    if (error && error._crateFigmaReaderSafe) throw error;
    throw new FigmaNetworkError('request-failed');
  } finally {
    rejectOnAbort = null;
    if (signal != null) signal.removeEventListener('abort', onCallerAbort);
    callSettled = true;
    settleIfDone();
  }
}

module.exports = {
  FIGMA_NETWORK_LIMITS,
  FIGMA_STREAM_LIMITS,
  fetchStreamWithLimits,
  FigmaNetworkError,
  createByteBudget,
  finalizeFigmaNetworkOperationTracking,
  linkTrackedFigmaNetworkSignal,
  fetchBufferWithLimits,
  trackFigmaNetworkOperation,
};
