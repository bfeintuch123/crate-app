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

function trackFigmaNetworkOperation(signal) {
  if (!signal || typeof signal !== 'object') return Promise.resolve();
  let resolveSettlement;
  const settlement = new Promise(resolve => { resolveSettlement = resolve; });
  trackedOperationBySignal.set(signal, {
    started: false,
    resolveSettlement,
  });
  return settlement;
}

function finalizeFigmaNetworkOperationTracking(signal) {
  const tracker = signal && typeof signal === 'object'
    ? trackedOperationBySignal.get(signal)
    : null;
  if (!tracker || tracker.started) return;
  tracker.resolveSettlement();
  trackedOperationBySignal.delete(signal);
}

function settleTrackedFigmaNetworkOperation(signal, tracker) {
  if (!tracker) return;
  tracker.resolveSettlement();
  if (trackedOperationBySignal.get(signal) === tracker) {
    trackedOperationBySignal.delete(signal);
  }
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
  }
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

  const operationTracker = signal == null ? null : trackedOperationBySignal.get(signal);
  if (operationTracker) operationTracker.started = true;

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
  if (operationTracker) {
    operation.then(
      () => settleTrackedFigmaNetworkOperation(signal, operationTracker),
      () => settleTrackedFigmaNetworkOperation(signal, operationTracker)
    );
  }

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
    throw new FigmaNetworkError('request-failed');
  } finally {
    clearTimeout(timeoutId);
    callerAbortReject = null;
    if (signal != null) signal.removeEventListener('abort', abortFromCaller);
  }
}

module.exports = {
  FIGMA_NETWORK_LIMITS,
  FigmaNetworkError,
  createByteBudget,
  finalizeFigmaNetworkOperationTracking,
  fetchBufferWithLimits,
  trackFigmaNetworkOperation,
};
