/**
 * Crate v2.0 — Figma Parser
 *
 * Extracts image assets from Figma files via the Figma REST API.
 *
 * Unlike desktop design tools, Figma files are cloud-native.
 * This parser works by:
 *   1. User provides a Figma file URL
 *   2. Parser extracts the file key from the URL
 *   3. API calls retrieve the file structure and image exports
 *   4. Images can be downloaded to local disk
 *
 * AUTHENTICATION:
 * Figma API requires a Personal Access Token (PAT).
 * The Electron app supplies a macOS Keychain-backed credential store.
 * FIGMA_PAT remains available as a non-persisted development override.
 */

'use strict';

const tree = require('./figma-tree-walk');
const { BaseParser } = require('./base');
const { normalizeToken } = require('./figma-credential-store');
const { redactUrlAndCredentialText, redactPrivatePathText } = require('./figma-redaction');
const {
  FIGMA_NETWORK_LIMITS,
  FIGMA_STREAM_LIMITS,
  FigmaNetworkError,
  createByteBudget,
  fetchBufferWithLimits,
  fetchStreamWithLimits,
  linkTrackedFigmaNetworkSignal,
} = require('./figma-network');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('node:https');

// Try to load the optional fetch implementation.
let fetch = null;

try {
  fetch = require('node-fetch');
} catch (e) {
  // node-fetch not installed
}
if (!fetch && typeof globalThis.fetch === 'function') {
  fetch = globalThis.fetch.bind(globalThis);
}

const FIGMA_API_BASE = 'https://api.figma.com/v1';

// ---------- Request observer (PR-7 fix round 1) ----------
// Main paces Figma requests by the tiers of Figma's rate limits.  Every
// request to the Figma API is reported once, when its response (or its
// failure) is known: the tier, the file key, the status and the rate-limit
// headers.  Nothing else (no token, no URL, no body).
const FIGMA_PLAN_TIERS = new Set(['enterprise', 'org', 'pro', 'starter', 'student']);
let configuredFigmaRequestObserver = null;
let configuredFigmaStreamRetryPolicy = null;
// Route B r2 (C2): main's one send gate.  Every authenticated Figma API send
// passes it once, at dispatch: a live wait Figma asked for refuses the send
// locally (no wire request, no debit, no new deadline), and an admitted send
// is debited once, then, to the sender it captures.  See createFigmaDispatch.
let configuredFigmaSendGate = null;

function figmaStreamRetryAllowed(endpoint) {
  const policy = configuredFigmaStreamRetryPolicy;
  if (typeof policy !== 'function') return true;
  const info = classifyFigmaApiRequest(`${FIGMA_API_BASE}${endpoint}`);
  try {
    return !!(info && info.fileKey && policy(info.fileKey));
  } catch (_) {
    return false;
  }
}

// Tier by endpoint, from Figma's rate-limit page: tier 1 GET file (any
// query), file nodes and rendered images; tier 2 image fills; tier 3 file
// metadata and users.  Other endpoints are not counted.
function classifyFigmaApiRequest(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch (_) {
    return null;
  }
  if (url.hostname !== 'api.figma.com') return null;
  const pathName = url.pathname.replace(/\/+$/, '');
  if (pathName === '/v1/me') return { tier: 3, fileKey: null };
  // A malformed escape in a key never throws here (Neon L2).
  const key = (raw) => {
    try {
      return decodeURIComponent(raw);
    } catch (_) {
      return raw;
    }
  };
  let match = pathName.match(/^\/v1\/files\/([^/]+)\/(meta|metadata)$/);
  if (match) return { tier: 3, fileKey: key(match[1]) };
  match = pathName.match(/^\/v1\/files\/([^/]+)\/images$/);
  if (match) return { tier: 2, fileKey: key(match[1]) };
  match = pathName.match(/^\/v1\/files\/([^/]+)(\/nodes)?$/);
  if (match) return { tier: 1, fileKey: key(match[1]) };
  match = pathName.match(/^\/v1\/images\/([^/]+)$/);
  if (match) return { tier: 1, fileKey: key(match[1]) };
  return null;
}

function notifyFigmaRequestObserver(info, response, observation = null) {
  const observer = configuredFigmaRequestObserver;
  if (typeof observer !== 'function') return;
  const header = (name) => {
    try {
      return response && response.headers && typeof response.headers.get === 'function'
        ? response.headers.get(name)
        : null;
    } catch (_) {
      return null;
    }
  };
  const planTier = String(header('x-figma-plan-tier') || '').trim().toLowerCase();
  const status = response && Number.isInteger(response.status) ? response.status : 0;
  try {
    observer({
      tier: info.tier,
      fileKey: info.fileKey,
      status,
      retryAfterMs: status === 429 ? parseFigmaRetryAfterMs(header('retry-after')) : null,
      planTier: FIGMA_PLAN_TIERS.has(planTier) ? planTier : null,
      rateLimitType: normalizeFigmaRateLimitType(header('x-figma-rate-limit-type')),
      // PR-7 round 9: the send was already charged when it was admitted.
      ...(observation && observation.precharged === true ? { precharged: true } : {}),
      // Route B r2 (C2): who sent it, captured at dispatch; a 429 settles
      // for that sender, whoever is current when the response arrives.
      ...(observation && typeof observation.sender === 'string' ? { sender: observation.sender } : {}),
    });
  } catch (_) {
    // An observer failure never affects the request.
  }
}

// The fetch every Figma API call uses: the request is sent unchanged; the
// observer hears about it once.
function observedFigmaFetch(rawUrl, options, observation = null) {
  const response = fetch(rawUrl, options);
  const info = configuredFigmaRequestObserver ? classifyFigmaApiRequest(rawUrl) : null;
  if (info) {
    Promise.resolve(response).then(
      (value) => notifyFigmaRequestObserver(info, value, observation),
      () => notifyFigmaRequestObserver(info, null, observation)
    );
  }
  return response;
}

// node-fetch 2 can leave its body open when a fixed-length reply closes
// early. Observe only this request, leaving sockets with the usual Agent.
async function fetchFigmaSummaryStream(options) {
  const base = https.globalAgent;
  const agent = Object.create(base);
  const stop = new AbortController();
  let signal;
  let body;
  let encodedReply;
  let finishWait;
  let incomplete = false;
  let immediate;
  let timer;

  function waitForHttpEnd(incoming) {
    return new Promise(resolve => {
      finishWait = () => {
        incoming.off('end', finishWait);
        finishWait = null;
        resolve();
      };
      incoming.once('end', finishWait);
    });
  }

  function abortAfterDrain(delay = 1) {
    if (signal.aborted || body?.destroyed) return;
    // The decoder may still have input or output queued behind reader
    // backpressure. Check only after a confirmed loss, for at most 11
    // waits (~2 s). If still busy, leave the normal limits in charge.
    if (body?.readableLength || body?.writableLength || body?.writableNeedDrain) {
      if (delay <= 1024) {
        timer = setTimeout(abortAfterDrain, delay, delay * 2);
        timer.unref();
      }
      return;
    }
    stop.abort();
    body?.destroy();
  }

  agent.addRequest = (request, requestOptions) => {
    // Keep the per-request adapter out of the Agent's pooled socket options.
    request.agent = base;
    requestOptions.agent = undefined;
    request.once('response', incoming => {
      if (incoming.statusCode !== 200 || incoming.headers['content-length'] == null) return;
      if (incoming.complete === false && incoming.headers['content-encoding']) {
        encodedReply = { request, incoming };
      }
      incoming.once('close', () => {
        if (incoming.complete === true || request.aborted) return finishWait?.();
        if (incoming.complete !== false || !incoming.readableAborted || signal.aborted) return;
        // Let fetch deliver its own errors first. Deflate can still be
        // waiting for the first wire byte before it exposes a Response.
        incomplete = true;
        if (finishWait) return finishWait();
        immediate = setImmediate(abortAfterDrain);
      });
    });
    return base.addRequest(request, requestOptions);
  };

  const fetchImpl = async (url, init) => {
    signal = AbortSignal.any([init.signal, stop.signal]);
    const response = await options.fetchImpl(url, { ...init, agent, signal });
    body = response?.body;
    if (!encodedReply || encodedReply.incoming.complete) return response;
    const { request, incoming } = encodedReply;
    // After decoder EOF, trailing padding can fill node-fetch's detached
    // input stream and prevent the native reply from reaching HTTP end.
    body.once('unpipe', input => {
      if (body.readableEnded && !incoming.complete && !incoming.destroyed && !signal.aborted) input.resume();
    });
    const guardedBody = {
      get destroyed() { return body.destroyed; },
      destroy: () => body.destroy(),
      async *[Symbol.asyncIterator]() {
        yield* body;
        // Padding can end a decoder while HTTP still expects more bytes.
        // Keep this last read inside the existing stall and abort race.
        if (incoming.complete) return;
        if (!incomplete && !request.aborted && !signal.aborted) await waitForHttpEnd(incoming);
        if (!incoming.complete) throw new FigmaNetworkError(incomplete ? 'timeout' : 'request-failed');
      },
    };
    return Object.create(response, { body: { value: guardedBody } });
  };
  try {
    const result = await fetchStreamWithLimits({ ...options, fetchImpl });
    if (incomplete) throw new FigmaNetworkError('timeout');
    return result;
  } finally {
    finishWait?.();
    clearImmediate(immediate);
    clearTimeout(timer);
  }
}

// PR-7 round 9 (Bryant, 2026-12-03): a background or automatic request is
// decided at the moment it is sent.  `gate({ tier, fileKey })` is main's
// live decision: Figma's current wait for the file's plan, the file's own
// tier 1 admission, and the atomic take of a tier 1 token that leaves the
// user reserve.  It runs synchronously inside the fetch call, after every
// local check before the send, so nothing comes between the decision and
// the send.  Only a request's first send is decided (a redirect hop belongs
// to the same request).  A refused send is never made, never reported to the
// observer and costs nothing; the request fails with a local denial.
function createFigmaDispatch(gate, { candidate = false, identification = false } = {}) {
  const local = typeof gate === 'function' ? gate : null;
  const send = typeof configuredFigmaSendGate === 'function' ? configuredFigmaSendGate : null;
  if (!local && !send) return null;
  // Route B r2 (C2): the caller's own gate decides first (a background
  // read's wait and budget, which may take its token); then the send gate
  // checks the live wait and debits the send once, unless the caller's gate
  // already took its token.  `candidate` is a token check before connect:
  // it is debited to no identity and held only by a wait that holds every
  // identity (main decides which; r2 D-3).
  const composed = (request) => {
    const decision = local ? local(request) : null;
    if (decision && decision.allow === false) return decision;
    if (!send) return decision;
    const precharged = !!(decision && decision.charged === true);
    const sendDecision = send({ ...request, precharged, candidate: candidate === true, identification: identification === true });
    if (sendDecision && sendDecision.allow === false) return sendDecision;
    return {
      allow: true,
      charged: precharged || !!(sendDecision && sendDecision.charged === true),
      ...(sendDecision && typeof sendDecision.sender === 'string' ? { sender: sendDecision.sender } : {}),
    };
  };
  return { gate: composed, decided: false, denial: null };
}

function figmaDispatchFetch(fetchImpl, dispatch) {
  if (!dispatch) return fetchImpl;
  return (rawUrl, init) => {
    let observation = null;
    if (!dispatch.decided) {
      dispatch.decided = true;
      // An aborted request is not sent, so it is neither decided nor charged.
      if (init && init.signal && init.signal.aborted) {
        const aborted = new Error('The Figma request was aborted before it was sent.');
        aborted.name = 'AbortError';
        throw aborted;
      }
      // PR-7 round 10 (Sol S10-1): every Figma API request is decided,
      // including those the tier table does not count (team discovery):
      // they are stopped by a wait for the identity like any other.
      const info = classifyFigmaApiRequest(rawUrl) || (isFigmaApiUrl(rawUrl) ? { tier: null, fileKey: null } : null);
      let decision = null;
      if (info) {
        try {
          decision = dispatch.gate({ tier: info.tier, fileKey: info.fileKey });
        } catch (_) {
          decision = { allow: false, reason: 'not-admitted' };
        }
      }
      if (decision && decision.allow === false) {
        dispatch.denial = {
          reason: typeof decision.reason === 'string' ? decision.reason : 'not-admitted',
          until: Number.isSafeInteger(decision.until) ? decision.until : null,
        };
        throw new Error('Crate did not send this Figma request.');
      }
      if (decision && decision.charged === true) {
        observation = { precharged: true, ...(typeof decision.sender === 'string' ? { sender: decision.sender } : {}) };
      }
    }
    return fetchImpl(rawUrl, init, observation);
  };
}

function isFigmaApiUrl(rawUrl) {
  try {
    return new URL(String(rawUrl)).hostname === 'api.figma.com';
  } catch (_) {
    return false;
  }
}

// PR-7 round 10: one document read's dispatch decisions.  `gate` is main's
// read gate; a request it refused for any reason except a live wait (the
// budget it may spend) marks the read deferred: it then waits for the
// budget instead of showing a failure.  A wait reads as a rate limit.
function createFigmaReadDispatch(gate) {
  if (typeof gate !== 'function') return null;
  const tracker = { deferred: false, gate: null };
  tracker.gate = (request) => {
    const decision = gate(request);
    if (decision && decision.allow === false && decision.reason !== 'wait') tracker.deferred = true;
    return decision;
  };
  return tracker;
}

function markFigmaReadDispatchDeferred(result, tracker) {
  if (tracker && tracker.deferred && result && result.scope && typeof result.scope === 'object') {
    result.scope.dispatchDeferred = true;
  }
  return result;
}

// The error a request refused at dispatch fails with.  A live wait reads as
// a rate limit with the wait Figma already gave (never a new 429, never a
// longer wait); any other refusal says only that nothing was sent.
function figmaDispatchDenialError(endpoint, denial, apiBudget = null) {
  const endpointCategory = figmaEndpointCategory(endpoint);
  if (denial.reason === 'wait') {
    const retryAfterMs = Math.max(1000, (denial.until || 0) - Date.now());
    markFigmaScanRateLimited(apiBudget, retryAfterMs);
    const error = safeFigmaParserError('Figma asked Crate to wait before sending this request.', {
      reason: 'rate-limited',
      endpointCategory,
      retryAfterMs,
    });
    error._crateFigmaDispatchDenied = 'wait';
    return error;
  }
  const error = safeFigmaParserError('Crate did not send this Figma request now.', {
    reason: 'not-sent',
    endpointCategory,
  });
  error._crateFigmaDispatchDenied = denial.reason;
  return error;
}

// Whether a request failed because it was refused at dispatch, and why
// ('wait', 'reserve', a tier 1 mode, ...), or null.
function getFigmaDispatchDenial(error) {
  return error && typeof error._crateFigmaDispatchDenied === 'string' ? error._crateFigmaDispatchDenied : null;
}

// A tier 1 send refused for any reason except a live wait: the caller does
// what it does when that request may not be sent at all.
function isFigmaTier1Deferral(error) {
  const denial = getFigmaDispatchDenial(error);
  return !!denial && denial !== 'wait';
}

// ---------- Streaming document reader host ----------
// The main process owns the request and the token; the document's bytes go
// to a reader process as copied chunks, at most FIGMA_READER_CREDIT_BYTES in
// flight.  Only a bounded summary comes back.
const FIGMA_STREAM_WORKER_PATH = path.join(__dirname, 'figma-stream-worker.js');
const FIGMA_READER_CREDIT_BYTES = 4 * 1024 * 1024;
const FIGMA_STREAM_RETRY_DELAY_MS = 2000;
const FIGMA_READER_ACK_TIMEOUT_MS = 30_000;
const FIGMA_READER_RESULT_TIMEOUT_MS = 60_000;
let configuredFigmaReaderLauncher = null;

// A launcher returns { postMessage, onMessage, onExit, kill } for one reader
// process.  Electron's main process configures utilityProcess.fork; the
// default is child_process.fork with structured-clone serialization.
function configureFigmaStreamReaderLauncher(launcher) {
  if (launcher !== null && typeof launcher !== 'function') {
    throw new TypeError('Figma reader launcher must be a function.');
  }
  configuredFigmaReaderLauncher = launcher;
}

function forkFigmaReaderProcess() {
  const { fork } = require('child_process');
  const child = fork(FIGMA_STREAM_WORKER_PATH, [], {
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return {
    postMessage(message) { child.send(message); },
    ref() { child.ref(); child.channel?.ref(); },
    unref() { child.channel?.unref(); child.unref(); },
    onMessage(handler) { child.on('message', handler); },
    onExit(handler) {
      child.on('exit', code => handler(code));
      child.on('error', () => handler(-1));
    },
    kill() { try { child.kill(); } catch (_) {} },
  };
}

function isFigmaReaderSummary(result, job) {
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(result) || !Array.isArray(result.imageRefs) || !record(result.refNames) ||
      !Array.isArray(result.missingNodeIds) || !Array.isArray(result.remoteIds)) return false;
  if (job.nodes) {
    return result.envelope === 'nodes' && Array.isArray(result.foundIds) && Array.isArray(result.absentIds);
  }
  if (!Array.isArray(result.imageNodeIds) || !Array.isArray(result.exportNodeIds) ||
      !record(result.nodeNames) || !record(result.scope)) return false;
  const { scopeMode, lockStatus } = result.scope;
  return job.currentPage
    ? scopeMode === 'current-page' && (lockStatus === 'locked' || lockStatus === 'unresolved')
    : scopeMode === 'entire-file' && lockStatus === 'entire-file';
}

// Only explicitly opted-in launchers use the tagged protocol. Overlapping
// reads keep their own processes and never displace an active job. At most
// one successful process stays idle. Permanent listeners capture the slot,
// never a job or its scope, bytes, callbacks or summary.
function createWarmFigmaReaderLauncher(spawn = forkFigmaReaderProcess, idleMs = 30_000) {
  const slots = new Set();
  let idle = null;
  let closed = false;
  let sequence = 0;

  function discard(slot) {
    if (!slots.delete(slot)) return;
    if (idle === slot) idle = null;
    clearTimeout(slot.timer);
    const job = slot.job;
    slot.job = null;
    try { slot.child.kill(); } catch (_) {}
    job?.exit?.(-1);
  }

  function createSlot() {
    const slot = { child: spawn(), job: null, timer: null };
    slots.add(slot);
    try {
      slot.child.onExit(() => discard(slot));
      slot.child.onMessage(message => {
        const job = slot.job;
        if (!job || message?.jobId !== job.id) return discard(slot);
        switch (message.type) {
          case 'ack':
            if (!Number.isSafeInteger(message.bytes) || message.bytes <= 0 || message.bytes > job.bytes) {
              return discard(slot);
            }
            job.bytes -= message.bytes;
            break;
          case 'located':
            if (!job.locating || typeof message.pageId !== 'string' || !message.pageId || message.pageId.length > 256) {
              return discard(slot);
            }
            job.locating = false;
            break;
          case 'done':
            if (!job.ending || job.bytes || !isFigmaReaderSummary(message.summary, job)) return discard(slot);
            break;
          case 'error': break;
          default: return discard(slot);
        }
        job.message(message);
      });
    } catch (error) {
      discard(slot);
      throw error;
    }
    return slot;
  }

  function launch() {
    if (closed) throw figmaReaderFailure('reader-failed');
    const slot = idle || createSlot();
    idle = null;
    clearTimeout(slot.timer);
    slot.timer = null;
    try {
      slot.child.ref?.();
    } catch (error) {
      discard(slot);
      throw error;
    }
    const job = { id: ++sequence, bytes: 0, ending: false };
    slot.job = job;
    return {
      onMessage(handler) { job.message = handler; },
      onExit(handler) { job.exit = handler; },
      postMessage(message) {
        if (slot.job !== job || job.ending) throw figmaReaderFailure('reader-failed');
        if (message.type === 'start') {
          job.locating = !!message.locateNodeId;
          job.nodes = message.scopeEntry?.envelope === 'nodes';
          job.currentPage = message.scopeEntry?.scopeMode === 'current-page';
        }
        if (message.type === 'chunk') job.bytes += message.data.byteLength;
        if (message.type === 'end') job.ending = true;
        slot.child.postMessage({ ...message, jobId: job.id });
      },
      kill() { if (slot.job === job) discard(slot); },
      release() {
        if (slot.job !== job) return;
        slot.job = null;
        if (idle || closed) return discard(slot);
        idle = slot;
        try { slot.child.unref?.(); } catch (_) { return discard(slot); }
        slot.timer = setTimeout(discard, idleMs, slot);
        slot.timer.unref();
      },
    };
  }
  launch.close = () => {
    closed = true;
    for (const slot of slots) discard(slot);
  };
  return launch;
}

function readerScopeEntry(scopeEntry) {
  if (!scopeEntry || typeof scopeEntry !== 'object') return null;
  return {
    scopeMode: scopeEntry.scopeMode === 'current-page' ? 'current-page' : 'entire-file',
    requestedPageId: typeof scopeEntry.requestedPageId === 'string' ? scopeEntry.requestedPageId : null,
    requestedNodeId: typeof scopeEntry.requestedNodeId === 'string' ? scopeEntry.requestedNodeId : null,
    warning: typeof scopeEntry.warning === 'string' ? scopeEntry.warning : null,
    // PR-3b-3: confirm a node is on its page, or summarize a /nodes envelope.
    confirmNode: scopeEntry.confirmNode === true,
    envelope: scopeEntry.envelope === 'nodes' ? 'nodes' : null,
    lookupIds: scopeEntry.envelope === 'nodes' && Array.isArray(scopeEntry.lookupIds)
      ? scopeEntry.lookupIds.filter(id => typeof id === 'string').slice(0, FIGMA_LOOKUP_BATCH_IDS)
      : null,
  };
}

// PR-3b-3 component lookups (plan §5.3).
const FIGMA_LOOKUP_BATCH_IDS = 200;
const FIGMA_LOOKUP_BATCH_CHARS = 4000;
const FIGMA_LOOKUP_MAX_ROUNDS = 8;
const FIGMA_LOOKUP_FULL_READ_THRESHOLD = 100;

// Batches of ids for /files/{key}/nodes?ids=: at most 200 ids and 4,000
// characters of encoded ids each.
function figmaLookupBatches(ids, maxIds = FIGMA_LOOKUP_BATCH_IDS, maxChars = FIGMA_LOOKUP_BATCH_CHARS) {
  const batches = [];
  let batch = [];
  let length = 0;
  for (const id of ids) {
    const encodedLength = encodeURIComponent(id).length + 1;
    if (batch.length > 0 && (batch.length >= maxIds || length + encodedLength > maxChars)) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(id);
    length += encodedLength;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

// A 404, or a 400 without a size or timeout keyword, on a scoped request.
function isFigmaScopedRequestRejected(error) {
  if (!error || !error._crateFigmaParserSafe) return false;
  return error._crateFigmaApiStatus === 404 ||
    (error._crateFigmaApiStatus === 400 && error._crateFigmaApiFailureReason === 'status-400');
}

// A 429 or a 401 during a URL refresh (PR-4 fix round 1, Neon M3).
function isFigmaRefreshRejection(error) {
  return !!(error && error._crateFigmaParserSafe && (error._crateFigmaApiStatus === 429 || error._crateFigmaApiStatus === 401));
}

function isFigmaRefusal(error) {
  const reason = error && error._crateFigmaApiFailureReason;
  return reason === 'too-large' || reason === 'response-too-large';
}

function figmaReaderFailure(reason) {
  const safeReason = typeof reason === 'string' && /^[a-z-]{1,32}$/.test(reason) ? reason : 'reader-failed';
  const error = new Error(`Figma document reader stopped (${safeReason}).`);
  error._crateFigmaReaderSafe = true;
  error.reason = safeReason;
  return error;
}

const FIGMA_READER_MAX_MESSAGE_BYTES = 1024 * 1024;

// Link check (preflight) limits, plan PR-5.2.  The quick requests (`/meta`,
// `?depth=1`, `/me`) share one short budget; a nested node's streamed read
// gets 30 s to its first byte (it replaces the old 12 s whole-check limit).
const FIGMA_LINK_CHECK_LIMITS = Object.freeze({
  quickTimeoutMs: 12_000,
  nodeFirstByteTimeoutMs: 30_000,
  // Test-seam documents are fed to the reader in pieces of this size.
  seamPieceBytes: 64 * 1024,
});

function entireFileLinkScope() {
  return {
    scopeMode: 'entire-file',
    lockStatus: 'entire-file',
    lockedPageId: null,
    lockedPageName: null,
    statusReason: null,
  };
}

// Starts a reader process for one document.  `deadlineAt` (optional) bounds
// every wait on the reader, so a stalled reader never outlives the scan.
// `locateNodeId`/`onLocated` (optional): the reader reports the page that
// encloses that node as soon as the stream shows it (a link check).
function startFigmaReader(scopeEntry, { deadlineAt = null, signal = null, locateNodeId = null, onLocated = null } = {}) {
  const launcher = configuredFigmaReaderLauncher || forkFigmaReaderProcess;
  let proc = null;
  let inFlight = 0;
  let settled = false;
  let failure = null;
  let located = null;
  const waiters = [];
  let resolveResult;
  let rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  result.catch(() => {});
  // An abort stops the reader at any point, including the wait for its
  // result after the last byte (Neon M2).
  if (signal && typeof signal.addEventListener === 'function') {
    const onAbort = () => fail(figmaReaderFailure('aborted'));
    if (signal.aborted) queueMicrotask(onAbort);
    else {
      signal.addEventListener('abort', onAbort, { once: true });
      const detach = () => signal.removeEventListener('abort', onAbort);
      result.then(detach, detach);
    }
  }
  const wake = () => { while (waiters.length > 0) waiters.shift()(); };
  const fail = (error) => {
    if (settled) return;
    settled = true;
    failure = error;
    rejectResult(error);
    wake();
    if (proc) proc.kill();
  };
  const boundedWait = (timeoutMs) => (
    Number.isSafeInteger(deadlineAt) ? Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now())) : timeoutMs
  );
  // A message to a reader whose channel already closed is a reader failure,
  // never a network failure (which would be retried).
  const post = (message) => {
    try {
      proc.postMessage(message);
    } catch (_) {
      fail(figmaReaderFailure('reader-failed'));
      throw failure;
    }
  };
  // The process starts with the first chunk, so an error response never
  // starts a reader.
  const ensureStarted = () => {
    if (proc || settled) return;
    try {
      proc = launcher();
    } catch (_) {
      fail(figmaReaderFailure('reader-failed'));
      throw failure;
    }
    proc.onMessage((message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'ack') {
        inFlight = Math.max(0, inFlight - (Number.isSafeInteger(message.bytes) ? message.bytes : 0));
        if (inFlight < FIGMA_READER_CREDIT_BYTES) wake();
      } else if (message.type === 'done') {
        if (settled) return;
        settled = true;
        resolveResult(message.summary);
        wake();
        if (typeof proc.release === 'function') proc.release();
        else proc.kill();
      } else if (message.type === 'error') {
        fail(figmaReaderFailure(message.reason));
      } else if (message.type === 'located') {
        if (settled || located || typeof onLocated !== 'function') return;
        if (typeof message.pageId !== 'string' || !message.pageId || message.pageId.length > 256) return;
        located = {
          pageId: message.pageId,
          pageName: typeof message.pageName === 'string' ? message.pageName.slice(0, 1024) : null,
        };
        try { onLocated(located); } catch (_) {}
      }
    });
    proc.onExit(() => fail(figmaReaderFailure('reader-failed')));
    post({
      type: 'start',
      scopeEntry: readerScopeEntry(scopeEntry),
      ...(typeof locateNodeId === 'string' && locateNodeId ? { locateNodeId } : {}),
    });
  };
  // A reader that stops answering is a failed read, never a hang.
  // A wait cut short by the scan deadline is a timeout, not a reader failure.
  const timeoutReason = () => (
    Number.isSafeInteger(deadlineAt) && Date.now() >= deadlineAt - 5 ? 'deadline' : 'reader-failed'
  );
  const waitWithTimeout = (timeoutMs) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      fail(figmaReaderFailure(timeoutReason()));
      resolve();
    }, boundedWait(timeoutMs));
    waiters.push(() => { clearTimeout(timer); resolve(); });
  });
  const sendPiece = async (piece) => {
    while (!failure && !settled && inFlight + piece.length > FIGMA_READER_CREDIT_BYTES && inFlight > 0) {
      await waitWithTimeout(FIGMA_READER_ACK_TIMEOUT_MS);
    }
    if (failure) throw failure;
    if (settled) throw figmaReaderFailure('reader-failed');
    inFlight += piece.length;
    post({ type: 'chunk', data: piece });
  };
  return {
    async write(chunk) {
      ensureStarted();
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      // Copy into fresh arrays of at most 1 MB: a view into a shared buffer
      // pool would otherwise carry unrelated bytes through structured clone,
      // and a large chunk would exceed the credit window.
      for (let offset = 0; offset < bytes.length; offset += FIGMA_READER_MAX_MESSAGE_BYTES) {
        const piece = new Uint8Array(Math.min(FIGMA_READER_MAX_MESSAGE_BYTES, bytes.length - offset));
        piece.set(bytes.subarray(offset, offset + piece.length));
        await sendPiece(piece);
      }
    },
    end() {
      ensureStarted();
      if (!settled) {
        post({ type: 'end' });
        const timer = setTimeout(() => fail(figmaReaderFailure(timeoutReason())), boundedWait(FIGMA_READER_RESULT_TIMEOUT_MS));
        result.then(() => clearTimeout(timer), () => clearTimeout(timer));
      }
      return result;
    },
    abort() { fail(figmaReaderFailure('aborted')); },
  };
}

// Maps a failure of a streamed read (network, reader or HTTP) to the safe
// parser error used everywhere else.  A stall or slow first byte is a
// timeout, never "too large".
function figmaStreamReadFailure(error, endpoint) {
  if (error && error._crateFigmaParserSafe) return error;
  if (error && error._crateFigmaReaderSafe) {
    return safeFigmaParserError(figmaApiFailureMessage(endpoint), {
      reason: error.reason === 'too-large'
        ? 'too-large'
        : (error.reason === 'aborted' || error.reason === 'deadline' ? 'timeout' : 'reader-failed'),
      endpointCategory: figmaEndpointCategory(endpoint)
    });
  }
  if (error && error._crateFigmaNetworkSafe) {
    return safeFigmaParserError(figmaApiFailureMessage(endpoint), {
      reason: error.reason,
      endpointCategory: figmaEndpointCategory(endpoint),
      sizeFacts: error.sizeFacts
    });
  }
  return safeFigmaParserError(figmaApiFailureMessage(endpoint), {
    reason: 'request-failed',
    endpointCategory: figmaEndpointCategory(endpoint)
  });
}

const FIGMA_MAX_RETRY_AFTER_MS = 31 * 24 * 60 * 60 * 1000;
const FIGMA_RATE_LIMIT_STATE = Symbol('crateFigmaRateLimitState');
let configuredCredentialStore = null;

function parseFigmaRetryAfterMs(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const seconds = Number(value.trim());
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  return Math.min(seconds * 1000, FIGMA_MAX_RETRY_AFTER_MS);
}

function getFigmaParserRetryAfterMs(value) {
  const retryAfterMs = value && typeof value === 'object'
    ? value._crateFigmaApiRetryAfterMs
    : null;
  return Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
    ? Math.min(retryAfterMs, FIGMA_MAX_RETRY_AFTER_MS)
    : null;
}

function normalizeFigmaRateLimitType(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text === 'low' || text === 'high' ? text : null;
}

function getFigmaScanRateLimitType(apiBudget) {
  const state = apiBudget && apiBudget[FIGMA_RATE_LIMIT_STATE];
  return state ? normalizeFigmaRateLimitType(state.rateLimitType) : null;
}

function markFigmaScanRateLimited(apiBudget, retryAfterMs = null, rateLimitType = null) {
  if (!apiBudget || typeof apiBudget !== 'object') return;
  const current = apiBudget[FIGMA_RATE_LIMIT_STATE] || { active: false, retryAfterMs: null };
  const safeRateLimitType = normalizeFigmaRateLimitType(rateLimitType);
  if (safeRateLimitType) current.rateLimitType = safeRateLimitType;
  const safeRetryAfterMs = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
    ? Math.min(retryAfterMs, FIGMA_MAX_RETRY_AFTER_MS)
    : null;
  current.active = true;
  current.retryAfterMs = Math.max(current.retryAfterMs || 0, safeRetryAfterMs || 0) || null;
  apiBudget[FIGMA_RATE_LIMIT_STATE] = current;
}

function isFigmaScanRateLimited(apiBudget) {
  return !!(apiBudget && apiBudget[FIGMA_RATE_LIMIT_STATE] && apiBudget[FIGMA_RATE_LIMIT_STATE].active);
}

function getFigmaScanRetryAfterMs(apiBudget) {
  if (!isFigmaScanRateLimited(apiBudget)) return null;
  const retryAfterMs = apiBudget[FIGMA_RATE_LIMIT_STATE].retryAfterMs;
  return Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
    ? Math.min(retryAfterMs, FIGMA_MAX_RETRY_AFTER_MS)
    : null;
}

function assertFigmaScanNotRateLimited(apiBudget, endpoint = '') {
  if (!isFigmaScanRateLimited(apiBudget)) return;
  throw safeFigmaParserError('Rate limit exceeded. Please wait a moment and try again.', {
    status: 429,
    reason: 'rate-limited',
    endpointCategory: figmaEndpointCategory(endpoint),
    retryAfterMs: getFigmaScanRetryAfterMs(apiBudget)
  });
}

// After a document read, the image map and render requests get their own
// budget (a fresh 120 s / 512 MB): a long streamed read must not use up the
// time of the requests that follow it.  The rate-limit state is shared with
// the scan's budget, so a 429 there still marks the scan.
function createFigmaFollowUpBudget(apiBudget) {
  const budget = createByteBudget(
    FIGMA_NETWORK_LIMITS.apiOperationBytes,
    FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
  );
  if (apiBudget && typeof apiBudget === 'object') {
    if (!apiBudget[FIGMA_RATE_LIMIT_STATE]) {
      apiBudget[FIGMA_RATE_LIMIT_STATE] = { active: false, retryAfterMs: null };
    }
    budget[FIGMA_RATE_LIMIT_STATE] = apiBudget[FIGMA_RATE_LIMIT_STATE];
  }
  return budget;
}

// The rate-limit facts one read learned, so every scan that shares the read
// (the Figma read lane) records them on its own budget.
function figmaReadRateLimitFacts(apiBudget) {
  if (!isFigmaScanRateLimited(apiBudget)) return null;
  return {
    retryAfterMs: getFigmaScanRetryAfterMs(apiBudget),
    rateLimitType: getFigmaScanRateLimitType(apiBudget),
  };
}

function abortableFigmaDelay(ms, signal) {
  return new Promise(resolve => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function figmaParserText(value) {
  if (value instanceof Error) return value.message || '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (e) {
    return String(value);
  }
}

function redactFigmaParserText(value) {
  return redactPrivatePathText(
    redactUrlAndCredentialText(figmaParserText(value))
      .replace(/\b\d+:\d+\b/g, '[redacted-figma-scope-id]')
  );
}

function formatFigmaParserScalar(value, fallback = 'unknown') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const redacted = redactFigmaParserText(value.trim());
  if (redacted.includes('[redacted')) return fallback;
  const safe = redacted.replace(/[^\w:.-]/g, '_').slice(0, 120);
  return safe || fallback;
}

function redactFigmaParserIssue(value) {
  if (value && typeof value === 'object' && !(value instanceof Error)) {
    return {
      ...value,
      ...(value.message != null ? { message: redactFigmaParserText(value.message) } : {}),
      ...(value.error != null ? { error: redactFigmaParserText(value.error) } : {}),
      ...(value.warning != null ? { warning: redactFigmaParserText(value.warning) } : {})
    };
  }
  return redactFigmaParserText(value);
}

function redactFigmaParserIssues(values) {
  return (Array.isArray(values) ? values : [values])
    .filter(value => value !== undefined && value !== null)
    .map(redactFigmaParserIssue);
}

function figmaEndpointCategory(endpoint) {
  const pathOnly = String(endpoint || '').split('?')[0];
  if (pathOnly === '/me') return 'user profile';
  if (/^\/files\/[^/]+\/(metadata|meta)$/.test(pathOnly)) return 'file metadata';
  if (/^\/files\/[^/]+\/images$/.test(pathOnly)) return 'file images';
  if (/^\/files\/[^/]+\/nodes$/.test(pathOnly)) return 'file nodes';
  if (/^\/files\/[^/]+$/.test(pathOnly)) return 'file';
  if (/^\/images\/[^/]+$/.test(pathOnly)) return 'rendered images';
  if (/^\/teams\/[^/]+\/projects$/.test(pathOnly)) return 'team projects';
  if (/^\/teams\/[^/]+$/.test(pathOnly)) return 'team';
  if (/^\/projects\/[^/]+\/files$/.test(pathOnly)) return 'project files';
  return 'request';
}

function figmaApiFailureMessage(endpoint, status = null, detail = null) {
  const parts = [figmaEndpointCategory(endpoint)];
  if (Number.isInteger(status)) parts.push(`status ${status}`);
  if (detail) parts.push(redactFigmaParserText(detail));
  return `Figma API request failed (${parts.join(', ')})`;
}

function safeFigmaParserError(message, details = {}) {
  const error = new Error(message);
  error._crateFigmaParserSafe = true;
  if (details && typeof details === 'object') {
    if (details.status != null) error._crateFigmaApiStatus = details.status;
    if (details.endpointCategory) error._crateFigmaApiEndpointCategory = details.endpointCategory;
    if (details.reason) error._crateFigmaApiFailureReason = details.reason;
    const sizeFacts = normalizeFigmaSizeFacts(details.sizeFacts);
    if (sizeFacts) error._crateFigmaApiSizeFacts = sizeFacts;
    if (Number.isSafeInteger(details.retryAfterMs) && details.retryAfterMs > 0) {
      error._crateFigmaApiRetryAfterMs = Math.min(details.retryAfterMs, FIGMA_MAX_RETRY_AFTER_MS);
    }
  }
  return error;
}

function figmaApiFailureReasonFromStatus(status) {
  if (status === 401) return 'invalid-token';
  if (status === 403) return 'access-denied';
  if (status === 404) return 'file-not-found';
  if (status === 429) return 'rate-limited';
  if (Number.isInteger(status) && status >= 500) return 'server-error';
  if (Number.isInteger(status)) return `status-${status}`;
  return 'request-failed';
}

const FIGMA_SIZE_BUCKETS = new Set(['over-128mb', 'over-512mb', 'over-2gb']);
const FIGMA_ERROR_BODY_BYTES = 4096;
const FIGMA_TOO_LARGE_REASONS = new Set(['response-too-large', 'aggregate-limit', 'too-large']);
const FIGMA_BUSY_REASONS = new Set(['timeout', 'figma-busy', 'server-error']);

function normalizeFigmaSizeFacts(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    limitSource: value.limitSource === 'declared' ? 'declared' : 'read',
    declaredBucket: FIGMA_SIZE_BUCKETS.has(value.declaredBucket) ? value.declaredBucket : null,
    compressed: value.compressed === true,
  };
}

function getFigmaParserSizeFacts(value) {
  return value && typeof value === 'object' ? normalizeFigmaSizeFacts(value._crateFigmaApiSizeFacts) : null;
}

// A 400 from Figma's file endpoint carries a short explanation.  Only these
// keywords are read from it; the body itself is never logged or stored.
// The change token is compared only with a token from the SAME source.
function normalizeFigmaChangeToken(value) {
  if (!value || typeof value !== 'object') return null;
  const source = value.source === 'meta' || value.source === 'depth1' ? value.source : null;
  if (!source) return null;
  // A malformed answer must not turn into a matching version by coercion.
  const clean = part => typeof part === 'string' && part.length <= 64 && /^[\w:.+-]+$/.test(part) ? part : null;
  const version = clean(value.version);
  const touchedAt = clean(value.touchedAt);
  if (!version && !touchedAt) return null;
  return { source, version, touchedAt };
}

function figmaBadRequestReason(errorBody) {
  if (!errorBody || errorBody.length === 0) return 'status-400';
  const text = errorBody.toString('utf8').toLowerCase();
  if (/too large|too big|exceed|request entity|payload/.test(text)) return 'too-large';
  if (/time ?out|timed out|try again|busy|unavailable/.test(text)) return 'figma-busy';
  return 'status-400';
}

function figmaFileFetchFailureWarning(isCurrentPage, failureReason) {
  const tail = isCurrentPage
    ? 'No Figma assets will be captured for this file in this session.'
    : 'No Figma assets from this file will be captured in this scan.';
  if (FIGMA_TOO_LARGE_REASONS.has(failureReason)) {
    return `This Figma file is too large for Crate to read right now. ${tail}`;
  }
  if (FIGMA_BUSY_REASONS.has(failureReason)) {
    // Route B r2 (C, approved by Bryant): Crate does not try again by itself.
    return `Figma did not finish sending this file in time. Use Scan Now in Settings to try again. ${tail}`;
  }
  if (failureReason === 'status-400') {
    return `Figma declined to send this file. Very large files can cause this. ${tail}`;
  }
  return null;
}

function figmaAssetFetchFailureWarning(failureReason) {
  if (FIGMA_TOO_LARGE_REASONS.has(failureReason) || FIGMA_BUSY_REASONS.has(failureReason)) {
    return 'Crate read this Figma file, but Figma did not return every image in time. Do not package until a scan gets them all.';
  }
  return 'Crate read this Figma file, but could not get every image from Figma. Do not package until a scan gets them all.';
}

// A 401 is checked on the raw status: the generic classifier's safe-text
// filter treats the word "token" as sensitive and would hide this reason.
function isFigmaInvalidTokenFailure(value) {
  return !!(value && typeof value === 'object' && (
    value._crateFigmaApiStatus === 401 || value._crateFigmaApiFailureReason === 'invalid-token'
  ));
}

// The error for a non-success Figma API response (shared by buffered and
// streamed requests).  A 400 body is keyword-matched only; it is never kept.
function figmaHttpFailureError(endpoint, response, errorBody, apiBudget) {
  const status = response.status;
  const reason = status === 400
    ? figmaBadRequestReason(errorBody)
    : figmaApiFailureReasonFromStatus(status);
  const endpointCategory = figmaEndpointCategory(endpoint);
  if (status === 401) {
    return safeFigmaParserError('Invalid Figma API token. Please check your Personal Access Token.', { status, reason, endpointCategory });
  }
  if (status === 403) {
    return safeFigmaParserError('Access denied. You may not have permission to view this Figma file.', { status, reason, endpointCategory });
  }
  if (status === 404) {
    return safeFigmaParserError('Figma file not found. Check that the file URL is correct and the file still exists.', { status, reason, endpointCategory });
  }
  if (status === 429) {
    const retryAfterMs = parseFigmaRetryAfterMs(
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('retry-after')
        : null
    );
    markFigmaScanRateLimited(
      apiBudget,
      retryAfterMs,
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('x-figma-rate-limit-type')
        : null
    );
    return safeFigmaParserError('Rate limit exceeded. Please wait a moment and try again.', {
      status,
      reason,
      endpointCategory,
      retryAfterMs
    });
  }
  return safeFigmaParserError(figmaApiFailureMessage(endpoint, status), { status, reason, endpointCategory });
}

function classifyFigmaParserFailure(value) {
  // Without /me on scans, a 401 on any request must still read as a rejected
  // token so polling stops.
  if (isFigmaInvalidTokenFailure(value)) return 'invalid-token';
  if (value && typeof value === 'object') {
    if (typeof value._crateFigmaApiFailureReason === 'string' && value._crateFigmaApiFailureReason.trim()) {
      return formatFigmaParserScalar(value._crateFigmaApiFailureReason, 'request-failed');
    }
    if (Number.isInteger(value._crateFigmaApiStatus)) {
      return figmaApiFailureReasonFromStatus(value._crateFigmaApiStatus);
    }
  }

  const text = figmaParserText(value).toLowerCase();
  if (text.includes('invalid figma api token') || text.includes('personal access token')) return 'invalid-token';
  if (text.includes('access denied') || text.includes('permission') || text.includes('forbidden') || text.includes('denied')) return 'access-denied';
  if (text.includes('not found')) return 'file-not-found';
  if (text.includes('rate limit')) return 'rate-limited';
  if (text.includes('timed out') || text.includes('timeout')) return 'timeout';
  return 'request-failed';
}

const FIGMA_SCOPE_REASONS = Object.freeze({
  NO_PAGE_OR_NODE: 'figma-current-page-no-page-or-node-param',
  REQUESTED_PAGE_NOT_FOUND: 'figma-current-page-requested-page-not-found',
  REQUESTED_NODE_NOT_FOUND: 'figma-current-page-requested-node-not-found',
  FILE_FETCH_FAILED: 'figma-current-page-file-fetch-failed',
  PROTOTYPE_FILE_FETCH_FAILED: 'figma-current-page-prototype-link-file-fetch-failed',
  ZERO_IMAGE_REFS: 'figma-current-page-zero-image-refs'
});
const FIGMA_CANONICAL_FILE_KEY_PARAM_NAMES = ['file-key', 'fileKey', 'file_key'];
const FIGMA_AMBIGUOUS_FILE_ID_PARAM_NAMES = ['file-id', 'fileId', 'file_id'];
const FIGMA_NESTED_URL_PARAM_NAMES = [
  'url',
  'href',
  'link',
  'u',
  'redirect',
  'redirectUrl',
  'redirect_url',
  'target',
  'targetUrl',
  'target_url',
  'fileUrl',
  'file_url',
  'file-url',
  'openUrl',
  'open_url',
  'deepLink',
  'deep_link',
  'deeplink'
];

function currentPageScopeWarning(statusReason, failureReason = null) {
  if (failureReason === 'rate-limited') {
    return 'Figma is temporarily rate limiting this scan. Crate will retry after a cooldown; no Figma assets will be captured for this file in this session until Figma allows the request.';
  }

  switch (statusReason) {
    case FIGMA_SCOPE_REASONS.NO_PAGE_OR_NODE:
      return 'Current Page Only could not find a page or node in the tracked Figma URL. No Figma assets will be captured for this file in this session.';
    case FIGMA_SCOPE_REASONS.REQUESTED_PAGE_NOT_FOUND:
      return 'Current Page Only could not find the requested page in the tracked Figma file. No Figma assets will be captured for this file in this session.';
    case FIGMA_SCOPE_REASONS.REQUESTED_NODE_NOT_FOUND:
      return 'Current Page Only could not find the requested node in the tracked Figma file. No Figma assets will be captured for this file in this session.';
    case FIGMA_SCOPE_REASONS.FILE_FETCH_FAILED:
      return 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.';
    case FIGMA_SCOPE_REASONS.PROTOTYPE_FILE_FETCH_FAILED:
      return 'Current Page Only could not read this Figma prototype link through the Figma API. Copy a design/file link from the Figma editor for this page, then relink the project.';
    case FIGMA_SCOPE_REASONS.ZERO_IMAGE_REFS:
      return 'Current Page Only resolved the page, but Crate found no exportable image assets on that page.';
    default:
      return null;
  }
}

// Reason keys Crate itself produces.  The generic redaction treats the word
// "token" as sensitive, which would hide 'invalid-token' from the auth check.
const FIGMA_SAFE_COUNT_KEYS = new Set(['invalid-token']);

function incrementCount(target, key) {
  const safeKey = FIGMA_SAFE_COUNT_KEYS.has(key) ? key : formatFigmaParserScalar(key || 'unknown', 'unknown');
  target[safeKey] = (target[safeKey] || 0) + 1;
}

function summarizeFigmaCandidateDiagnostics({
  fileKeys = [],
  scopeEntries = [],
  metadataDiagnostics = [],
  extractionDiagnostics = []
} = {}) {
  const uniqueCandidateCount = new Set(
    (Array.isArray(fileKeys) ? fileKeys : [])
      .filter(key => typeof key === 'string' && key.trim())
      .map(key => key.trim())
  ).size;

  const summary = {
    candidateCount: uniqueCandidateCount,
    candidateStrategyCounts: {},
    candidateSourceCounts: {},
    parsedScopeCounts: {
      withPageOrNode: 0,
      withoutPageOrNode: 0
    },
    metadataStatusCounts: {},
    metadataFailureReasonCounts: {},
    fileFetchStatusCounts: {},
    fileFetchFailureReasonCounts: {},
    lockStatusCounts: {},
    statusReasonCounts: {},
    assetFetchStatusCounts: {},
    assetFetchFailureReasonCounts: {},
    fileFetchSizeLimitSourceCounts: {},
    fileFetchDeclaredSizeCounts: {},
    fileFetchCompressionCounts: {},
    versionSourceCounts: {},
    readDecisionCounts: {},
    assetResultCounts: {
      withAssets: 0,
      withoutAssets: 0
    },
    retryAfterMs: null
  };

  const includeRetryAfter = (value) => {
    if (!Number.isSafeInteger(value) || value <= 0) return;
    summary.retryAfterMs = Math.max(summary.retryAfterMs || 0, Math.min(value, FIGMA_MAX_RETRY_AFTER_MS));
  };

  for (const entry of Array.isArray(scopeEntries) ? scopeEntries : []) {
    incrementCount(summary.candidateStrategyCounts, entry && entry.isCandidateFallback ? 'fallback' : 'primary');
    incrementCount(summary.candidateSourceCounts, entry && entry.candidateSource ? entry.candidateSource : 'unknown');
    if (entry && (entry.requestedPageId || entry.requestedNodeId)) {
      summary.parsedScopeCounts.withPageOrNode += 1;
    } else {
      summary.parsedScopeCounts.withoutPageOrNode += 1;
    }
  }

  for (const diagnostic of Array.isArray(metadataDiagnostics) ? metadataDiagnostics : []) {
    incrementCount(summary.metadataStatusCounts, diagnostic && diagnostic.metadataStatus);
    if (diagnostic && diagnostic.metadataStatus === 'failed') {
      incrementCount(summary.metadataFailureReasonCounts, diagnostic.metadataFailureReason || 'unknown');
    }
    includeRetryAfter(diagnostic && diagnostic.retryAfterMs);
  }

  for (const diagnostic of Array.isArray(extractionDiagnostics) ? extractionDiagnostics : []) {
    incrementCount(summary.fileFetchStatusCounts, diagnostic && diagnostic.fileFetchStatus);
    if (diagnostic && diagnostic.fileFetchStatus === 'failed') {
      incrementCount(summary.fileFetchFailureReasonCounts, diagnostic.fileFetchFailureReason || 'unknown');
    }
    incrementCount(summary.lockStatusCounts, diagnostic && diagnostic.lockStatus);
    incrementCount(summary.statusReasonCounts, diagnostic && diagnostic.statusReason ? diagnostic.statusReason : 'none');
    if (diagnostic && diagnostic.fileFetchStatus === 'success') {
      incrementCount(summary.assetFetchStatusCounts, diagnostic.assetFetchStatus);
      if (diagnostic.assetFetchStatus === 'failed') {
        incrementCount(summary.assetFetchFailureReasonCounts, diagnostic.assetFetchFailureReason || 'unknown');
      }
    }
    if (diagnostic && typeof diagnostic.changeSource === 'string') {
      incrementCount(summary.versionSourceCounts, diagnostic.changeSource);
    }
    if (diagnostic && typeof diagnostic.readDecision === 'string') {
      incrementCount(summary.readDecisionCounts, diagnostic.readDecision);
    }
    const sizeFacts = normalizeFigmaSizeFacts(diagnostic && diagnostic.fileFetchSizeFacts);
    if (sizeFacts) {
      incrementCount(summary.fileFetchSizeLimitSourceCounts, sizeFacts.limitSource);
      if (sizeFacts.declaredBucket) incrementCount(summary.fileFetchDeclaredSizeCounts, sizeFacts.declaredBucket);
      incrementCount(summary.fileFetchCompressionCounts, sizeFacts.compressed ? 'compressed' : 'uncompressed');
    }
    if (diagnostic && diagnostic.assetCount > 0) summary.assetResultCounts.withAssets += 1;
    else summary.assetResultCounts.withoutAssets += 1;
    includeRetryAfter(diagnostic && diagnostic.retryAfterMs);
  }

  return summary;
}

class FigmaParser extends BaseParser {
  constructor(options = {}) {
    super();
    this.credentialStore = options.credentialStore || configuredCredentialStore;
  }

  static configureCredentialStore(credentialStore) {
    configuredCredentialStore = credentialStore || null;
  }

  // Main's request observer (PR-7): see classifyFigmaApiRequest.
  // PR-7 fix round 3 (Bryant D2): whether a dropped or stalled document
  // stream of a file may be retried once.  Without a policy it may.
  static configureStreamRetryPolicy(policy) {
    if (policy !== null && typeof policy !== 'function') {
      throw new TypeError('Figma stream retry policy must be a function.');
    }
    configuredFigmaStreamRetryPolicy = policy;
  }

  // Route B r2 (C2): main's send gate (see createFigmaDispatch).
  static configureSendGate(gate) {
    if (gate !== null && typeof gate !== 'function') {
      throw new TypeError('Figma send gate must be a function.');
    }
    configuredFigmaSendGate = gate;
  }

  static configureRequestObserver(observer) {
    if (observer !== null && typeof observer !== 'function') {
      throw new TypeError('Figma request observer must be a function.');
    }
    configuredFigmaRequestObserver = observer;
  }

  /**
   * Figma-specific dedupe.
   * Base parser dedupe is path-based, but Figma assets are URL/imageRef objects.
   *
   * Priority:
   *   1) imageRef
   *   2) url
   *   3) nodeId
   */
  deduplicateFigmaAssets(assets) {
    const seen = new Set();
    return assets.filter((asset) => {
      const fileKey = String(asset.figmaFileKey || asset.fileKey || '').trim();
      const assetKey = String(asset.figmaAssetKey || asset.imageRef || asset.url || asset.nodeId || '').trim();
      // A node id or CDN URL is only meaningful within its Figma file.  Do
      // not guess a file identity from a display name; retain keyless records.
      if (!fileKey || !assetKey) return true;
      const key = `${fileKey}\u0000${assetKey}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Build a stable per-asset display name and include a short unique salt.
   * This keeps distinct Figma assets from collapsing later when filenames are derived from `asset.name`.
   */
  buildFigmaAssetName(baseName, stableKey) {
    const safeBase = String(baseName || stableKey || 'figma-asset').trim();
    const key = String(stableKey || '').trim();
    if (!key) return safeBase;
    const keyDigest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    return `${keyDigest}__${safeBase}`;
  }

  /**
   * Get stored Figma Personal Access Token.
   * @returns {Promise<string|null>}
   */
  async getStoredToken() {
    if (this.credentialStore && typeof this.credentialStore.getToken === 'function') {
      return this.credentialStore.getToken();
    }
    return typeof process.env.FIGMA_PAT === 'string' && process.env.FIGMA_PAT.trim()
      ? process.env.FIGMA_PAT.trim()
      : null;
  }

  /**
   * Store Figma Personal Access Token.
   * @param {string} token - Figma PAT to store
   * @returns {Promise<boolean>} - true if stored successfully
   */
  async storeToken(token) {
    if (!this.credentialStore || typeof this.credentialStore.storeToken !== 'function') return false;
    return this.credentialStore.storeToken(token);
  }

  /**
   * Delete stored Figma Personal Access Token.
   *
   * @returns {Promise<boolean>} - true if deleted successfully
   */
  async deleteToken() {
    if (!this.credentialStore || typeof this.credentialStore.deleteToken !== 'function') return false;
    return this.credentialStore.deleteToken();
  }

  /**
   * Extract assets from a Figma file.
   *
   * @param {string} filePath - Figma file URL or local .fig file path
   * @returns {Promise<Array<{path: string, source: string, exists: boolean, nodeId?: string, name?: string}>>}
   */
  async extractAssets(filePath) {
    // Check if node-fetch is available
    if (!fetch) {
      throw new Error(
        'Figma parser requires: npm install node-fetch@2\n' +
        'Run this command in the parsers directory and try again.'
      );
    }

    // Check if this is a local .fig file
    if (filePath.endsWith('.fig') && !filePath.includes('://')) {
      throw new Error(
        'Figma files are cloud-based. Please provide a Figma URL instead, or set up the Figma API connection.\n\n' +
        'Example URL: https://www.figma.com/file/ABC123/My-File\n\n' +
        'To use the Figma API:\n' +
        '  1. Generate a Personal Access Token at https://www.figma.com/developers/api#access-tokens\n' +
        '  2. Connect Figma from Crate Settings.'
      );
    }

    // Extract file key from URL
    const fileKey = FigmaParser.extractFileKey(filePath);
    if (!fileKey) {
      throw new Error(
        'Invalid Figma URL. Expected format:\n' +
        '  https://www.figma.com/file/ABC123/File-Name\n' +
        '  https://www.figma.com/design/ABC123/File-Name\n' +
        '  https://www.figma.com/proto/ABC123/File-Name'
      );
    }

    // Get stored token
    const token = await this.getStoredToken();
    if (!token) {
      throw new Error(
        'Figma API requires authentication.\n\n' +
        'Setup instructions:\n' +
        '  1. Generate a Personal Access Token at:\n' +
        '     https://www.figma.com/developers/api#access-tokens\n\n' +
        '  2. Connect Figma from Crate Settings.'
      );
    }

    const assets = [];
    const apiBudget = createByteBudget(
      FIGMA_NETWORK_LIMITS.apiOperationBytes,
      FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
    );

    // Fetch file structure
    const fileData = await this._fetchAPI(`/files/${fileKey}`, token, apiBudget);

    // Find all nodes with image fills or that are exportable
    const imageNodeIds = [];
    const nodeNames = {};
    this._findImageNodes(fileData.document, imageNodeIds, nodeNames);

    if (imageNodeIds.length === 0) {
      // No exportable nodes found
      return assets;
    }

    // Request image exports for all nodes (batch request)
    const batches = this._imageBatches(imageNodeIds);

    for (const batch of batches) {
      try {
        const imagesData = await this._fetchAPI(
          this._imageEndpoint(fileKey, batch),
          token,
          apiBudget
        );

        if (imagesData.images) {
          for (const [nodeId, url] of Object.entries(imagesData.images)) {
            if (url) {
              assets.push({
                path: url,
                source: 'figma-api',
                exists: true,
                nodeId,
                name: nodeNames[nodeId] || nodeId
              });
            }
          }
        }
      } catch (err) {
        // Continue with other batches on error
      }
    }

    return this.deduplicateAssets(assets);
  }

  /**
   * Download assets from CDN URLs to a local directory.
   *
   * @param {Array<{path: string, name?: string}>} assets - Assets with CDN URLs
   * @param {string} destDir - Destination directory
   * @returns {Promise<string[]>} - Array of local file paths
   */
  async downloadAssets(assets, destDir) {
    if (!fetch) {
      throw new Error('node-fetch is required for downloading assets');
    }

    // Ensure destination directory exists
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    const downloadedPaths = [];
    const assetBudget = createByteBudget(
      FIGMA_NETWORK_LIMITS.assetOperationBytes,
      FIGMA_NETWORK_LIMITS.assetOperationTimeoutMs
    );

    for (const asset of assets) {
      try {
        const { response, buffer } = await fetchBufferWithLimits({
          fetchImpl: observedFigmaFetch,
          url: asset.path,
          timeoutMs: FIGMA_NETWORK_LIMITS.requestTimeoutMs,
          maxBytes: FIGMA_NETWORK_LIMITS.assetResponseBytes,
          budget: assetBudget,
          maxRedirects: FIGMA_NETWORK_LIMITS.assetRedirects,
        });
        if (!response.ok) {
          continue;
        }

        // Determine filename
        const safeName = (asset.name || asset.nodeId || 'asset')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .substring(0, 100);
        const filename = `${safeName}.png`;
        const localPath = path.join(destDir, filename);

        // Write file
        fs.writeFileSync(localPath, buffer);
        downloadedPaths.push(localPath);
      } catch (err) {
        // Skip failed downloads
      }
    }

    return downloadedPaths;
  }

  /**
   * Make an authenticated request to the Figma API.
   * @private
   */
  async _fetchAPI(endpoint, token, apiBudget = null, options = {}) {
    assertFigmaScanNotRateLimited(apiBudget, endpoint);
    const url = `${FIGMA_API_BASE}${endpoint}`;
    // PR-7 round 9: a background request's own dispatch decision.  Route B
    // r2 (C2, D-15): a candidate token's check passes the send gate too, so
    // a dispatched check counts as one request (to no identity).
    const candidateCheck = !!(options && options.observe === false);
    const dispatch = createFigmaDispatch(candidateCheck ? null : options && options.dispatchGate, {
      candidate: candidateCheck,
      identification: candidateCheck && options.identification === true,
    });
    try {
      const { response, buffer, errorBody } = await fetchBufferWithLimits({
        // Only a candidate token's check (`observe: false`) is not reported:
        // its limits are not yet those of the connected identity (Neon B3).
        fetchImpl: candidateCheck ? figmaDispatchFetch(fetch, dispatch) : figmaDispatchFetch(observedFigmaFetch, dispatch),
        url,
        headers: { 'X-Figma-Token': token },
        signal: options && options.signal,
        timeoutMs: FIGMA_NETWORK_LIMITS.requestTimeoutMs,
        maxBytes: FIGMA_NETWORK_LIMITS.apiResponseBytes,
        budget: apiBudget || createByteBudget(
          FIGMA_NETWORK_LIMITS.apiOperationBytes,
          FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
        ),
        maxRedirects: FIGMA_NETWORK_LIMITS.apiRedirects,
        errorBodyBytes: FIGMA_ERROR_BODY_BYTES,
      });

      if (!response.ok) {
        throw figmaHttpFailureError(endpoint, response, errorBody, apiBudget);
      }

      try {
        return JSON.parse(buffer.toString('utf8'));
      } catch (e) {
        throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
          reason: 'invalid-json',
          endpointCategory: figmaEndpointCategory(endpoint)
        });
      }
    } catch (e) {
      // #384 fix c1 (MF-1): a URL refresh shares one budget per file across
      // its requests; a request a wait kept from being sent does not mark
      // that budget, so a later request is still decided at its own send.
      if (dispatch && dispatch.denial) {
        throw figmaDispatchDenialError(endpoint, dispatch.denial, options && options.refresh === true ? null : apiBudget);
      }
      if (e && e._crateFigmaNetworkSafe) {
        throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
          reason: e.reason,
          endpointCategory: figmaEndpointCategory(endpoint),
          sizeFacts: e.sizeFacts
        });
      }
      if (e && e.name === 'AbortError') {
        throw safeFigmaParserError(figmaApiFailureMessage(endpoint, null, 'timed out after 30s'), {
          reason: 'timeout',
          endpointCategory: figmaEndpointCategory(endpoint)
        });
      }
      if (e && e._crateFigmaParserSafe) throw e;
      throw safeFigmaParserError(figmaApiFailureMessage(endpoint));
    }
  }

  _findImageNodes(node, nodeIds, nodeNames) {
    tree.collect(node, { nodeIds, nodeNames });
  }

  _findImageFillRefs(node, imageRefs, refNames) {
    tree.collect(node, { imageRefs, refNames });
  }

  _isLikelyNodeReference(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    const normalized = FigmaParser.normalizeNodeId(value);
    return !!normalized && /^\d+:\d+(?::\d+)*$/.test(normalized);
  }

  _addNodeReference(value, nodeIds) {
    if (!this._isLikelyNodeReference(value)) return;
    nodeIds.add(FigmaParser.normalizeNodeId(value));
  }

  _findReferencedNodeIds(node, nodeIds) {
    tree.collect(node, { parser: this, references: nodeIds });
  }

  _findScopedImageFillRefs(scopedRoot, document, imageRefs, refNames) {
    tree.indexDocument(document).collectScope(scopedRoot, { parser: this, imageRefs, refNames });
  }

  _findNodeById(node, targetId) {
    return tree.find(node, targetId);
  }

  _findEnclosingPage(node, targetId, currentPage = null) {
    return tree.find(node, targetId, true, currentPage);
  }

  _imageBatches(ids) {
    return figmaLookupBatches(ids, 500, 4000);
  }

  _imageEndpoint(fileKey, batch, version = null) {
    // Keep simple numeric pairs in their existing wire form. Instance IDs
    // and any query delimiters are encoded individually, never as a list.
    const ids = batch.map(id => /^\d+:\d+$/.test(id) ? id : encodeURIComponent(id)).join(',');
    if (ids.length > 4000) throw new Error('Figma render ID too long');
    return '/images/' + fileKey + '?ids=' + ids + '&format=png&scale=2' +
      (version ? '&version=' + encodeURIComponent(version) : '');
  }

  _figmaExtractionResult({ assets = [], errors = [], warnings = [], scope }) {
    if (
      scope && scope.fileFetchStatus === 'success' && scope.assetFetchStatus === 'failed' &&
      !scope.warning && !(Number.isSafeInteger(scope.retryAfterMs) && scope.retryAfterMs > 0)
    ) {
      scope = { ...scope, warning: figmaAssetFetchFailureWarning(scope.assetFetchFailureReason) };
      warnings = [...warnings, scope.warning];
    }
    const safeScope = scope ? {
      ...scope,
      warning: scope.warning ? redactFigmaParserText(scope.warning) : scope.warning,
      statusReason: scope.statusReason ? formatFigmaParserScalar(scope.statusReason) : null
    } : scope;

    return {
      assets,
      errors: redactFigmaParserIssues(errors),
      warnings: redactFigmaParserIssues(warnings),
      scope: safeScope
    };
  }

  /**
   * Extract the file key from a Figma URL.
   *
   * Supported URL formats:
   *   https://www.figma.com/file/FILEKEY/...
   *   https://www.figma.com/design/FILEKEY/...
   *   https://www.figma.com/proto/FILEKEY/...
   *
   * @param {string} url - Figma URL
   * @returns {string|null} - File key or null if URL is invalid
   */
  static extractFileKey(url) {
    if (!url || typeof url !== 'string') return null;

    const candidates = FigmaParser._figmaFileKeyCandidates(url);
    return candidates.length > 0 ? candidates[0] : null;
  }

  static _normalizeFigmaFileKey(value) {
    if (!value || typeof value !== 'string') return null;

    let key = value.trim();
    try {
      key = decodeURIComponent(key);
    } catch (e) {
      // Keep the raw value when decoding fails.
    }

    key = key.trim();
    return /^[a-zA-Z0-9_-]+$/.test(key) ? key : null;
  }

  static _figmaFileKeyCandidates(url) {
    return FigmaParser._figmaFileKeyCandidateDetails(url).map(match => match.key);
  }

  static _figmaFileKeyCandidateDetails(url) {
    if (!url || typeof url !== 'string') return [];

    const matches = [];
    let order = 0;
    const matchByKey = new Map();
    const addMatch = (key, priority, source) => {
      const normalized = FigmaParser._normalizeFigmaFileKey(key);
      if (!normalized) return;
      const existing = matchByKey.get(normalized);
      if (existing) {
        if (priority < existing.priority) {
          existing.priority = priority;
          existing.source = source;
        }
        return;
      }
      const match = { key: normalized, priority, order: order++, source };
      matchByKey.set(normalized, match);
      matches.push(match);
    };

    const directRoutePatterns = [
      /(?:https?:\/\/)?(?:www\.|embed\.)?figma\.com\/(?:file|design|board|slides|deck|site|buzz|make)\/([a-zA-Z0-9_-]+)(?:\/branch\/([a-zA-Z0-9_-]+))?/i,
      /^figma:\/\/(?:file|design|board|slides|deck|site|buzz|make)\/([a-zA-Z0-9_-]+)(?:\/branch\/([a-zA-Z0-9_-]+))?/i
    ];
    const protoRoutePatterns = [
      /(?:https?:\/\/)?(?:www\.|embed\.)?figma\.com\/proto\/([a-zA-Z0-9_-]+)/i,
      /^figma:\/\/proto\/([a-zA-Z0-9_-]+)/i
    ];

    const readFileKeyParams = (params) => {
      for (const name of FIGMA_CANONICAL_FILE_KEY_PARAM_NAMES) {
        addMatch(params.get(name), 1, 'canonical-param');
      }
      for (const name of FIGMA_AMBIGUOUS_FILE_ID_PARAM_NAMES) {
        addMatch(params.get(name), 3, 'ambiguous-file-id-param');
      }
    };

    for (const candidate of FigmaParser._figmaUrlCandidates(url)) {
      for (const pattern of directRoutePatterns) {
        const match = candidate.match(pattern);
        if (match) addMatch(match[2] || match[1], 0, 'direct-route');
      }

      try {
        const parsed = new URL(candidate);
        readFileKeyParams(parsed.searchParams);
        if (parsed.hash) {
          const hashText = parsed.hash.replace(/^#/, '').replace(/^\?/, '');
          if (hashText) {
            readFileKeyParams(new URLSearchParams(hashText));
            const hashQueryIndex = hashText.indexOf('?');
            if (hashQueryIndex >= 0) {
              readFileKeyParams(new URLSearchParams(hashText.slice(hashQueryIndex + 1)));
            }
          }
        }
      } catch (e) {
        // Regex fallback below handles malformed desktop handoff strings.
      }

      const fileKeyParamPattern = /[?&#](file-key|fileKey|file_key|file-id|fileId|file_id)=([^&#]+)/gi;
      let paramMatch = null;
      while ((paramMatch = fileKeyParamPattern.exec(candidate)) !== null) {
        const priority = FIGMA_AMBIGUOUS_FILE_ID_PARAM_NAMES.includes(paramMatch[1]) ? 3 : 1;
        const source = priority === 1 ? 'canonical-param' : 'ambiguous-file-id-param';
        addMatch(paramMatch[2], priority, source);
      }

      for (const pattern of protoRoutePatterns) {
        const match = candidate.match(pattern);
        if (match) addMatch(match[1], 2, 'prototype-route');
      }
    }

    matches.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
    return matches;
  }

  static _figmaUrlCandidates(url) {
    if (!url || typeof url !== 'string') return [];

    const candidates = [];
    const seen = new Set();
    const queue = [url.trim()];
    const pushCandidate = (value) => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      candidates.push(trimmed);
      queue.push(trimmed);
    };

    while (queue.length > 0 && candidates.length < 16) {
      const current = queue.shift();
      if (typeof current !== 'string' || !current.trim()) continue;
      if (!seen.has(current)) {
        seen.add(current);
        candidates.push(current);
      }

      let decoded = current;
      try {
        decoded = decodeURIComponent(current);
      } catch (e) {
        decoded = current;
      }
      if (decoded && decoded !== current) {
        pushCandidate(decoded);
      }

      try {
        const parsed = new URL(current);
        for (const name of FIGMA_NESTED_URL_PARAM_NAMES) {
          const value = parsed.searchParams.get(name);
          if (value && /(?:figma\.com|^figma:\/\/)/i.test(value)) {
            pushCandidate(value);
          }
        }

        if (parsed.hash) {
          const hashText = parsed.hash.replace(/^#/, '').replace(/^\?/, '');
          if (hashText) {
            pushCandidate(hashText);
            const hashParams = new URLSearchParams(hashText);
            for (const name of FIGMA_NESTED_URL_PARAM_NAMES) {
              const value = hashParams.get(name);
              if (value && /(?:figma\.com|^figma:\/\/)/i.test(value)) {
                pushCandidate(value);
              }
            }
          }
        }
      } catch (e) {
        // Keep regex extraction for malformed desktop handoff strings.
      }

      const embeddedMatches = String(decoded).match(/(?:https?:\/\/(?:(?:www|embed)\.)?figma\.com|figma:\/\/)[^\s"'<>]+/gi) || [];
      for (const embedded of embeddedMatches) {
        pushCandidate(embedded);
      }
    }

    return candidates;
  }

  /**
   * Normalize a Figma node/page id from a URL query parameter.
   */
  static normalizeNodeId(value) {
    if (!value || typeof value !== 'string') return null;

    let normalized = value.trim();
    if (!normalized) return null;

    try {
      normalized = decodeURIComponent(normalized);
    } catch (e) {
      // Keep the raw value when decoding fails.
    }

    if (/^I?\d+(?:[:-]\d+)+(?:;I?\d+(?:[:-]\d+)+)*$/.test(normalized)) {
      normalized = normalized.replace(/-/g, ':');
    }

    return normalized || null;
  }

  /**
   * Parse the page/node lock encoded in a tracked Figma URL snapshot.
   */
  static parseScopeFromTrackedUrl(url) {
    const fileKey = FigmaParser.extractFileKey(url);
    const result = {
      fileKey,
      requestedPageId: null,
      requestedNodeId: null,
    };

    if (!url || typeof url !== 'string') {
      return result;
    }

    const readParam = (params, names) => {
      for (const name of names) {
        const value = params.get(name);
        if (value) return value;
      }
      return null;
    };

    const mergeParams = (params) => {
      if (!result.requestedPageId) {
        result.requestedPageId = FigmaParser.normalizeNodeId(readParam(params, ['page-id', 'pageId', 'page_id']));
      }
      if (!result.requestedNodeId) {
        result.requestedNodeId = FigmaParser.normalizeNodeId(readParam(params, [
          'node-id',
          'nodeId',
          'node_id',
          'starting-point-node-id',
          'startingPointNodeId',
          'starting_point_node_id'
        ]));
      }
    };

    try {
      for (const candidate of FigmaParser._figmaUrlCandidates(url)) {
        const parsed = new URL(candidate);
        mergeParams(parsed.searchParams);
        if (parsed.hash) {
          const hashText = parsed.hash.replace(/^#/, '').replace(/^\?/, '');
          mergeParams(new URLSearchParams(hashText));
          const hashQueryIndex = hashText.indexOf('?');
          if (hashQueryIndex >= 0) {
            mergeParams(new URLSearchParams(hashText.slice(hashQueryIndex + 1)));
          }
        }
        if (result.requestedPageId || result.requestedNodeId) return result;
      }
    } catch (e) {
      // Fall through to regex extraction for malformed or desktop-style links.
    }

    for (const candidate of FigmaParser._figmaUrlCandidates(url)) {
      const pageMatch = candidate.match(/[?&#](?:page-id|pageId|page_id)=([^&#]+)/i);
      const nodeMatch = candidate.match(/[?&#](?:node-id|nodeId|node_id|starting-point-node-id|startingPointNodeId|starting_point_node_id)=([^&#]+)/i);
      result.requestedPageId = result.requestedPageId || FigmaParser.normalizeNodeId(pageMatch ? pageMatch[1] : null);
      result.requestedNodeId = result.requestedNodeId || FigmaParser.normalizeNodeId(nodeMatch ? nodeMatch[1] : null);
      if (result.requestedPageId || result.requestedNodeId) break;
    }
    return result;
  }

  _resolveScopeRoot(document, scopeEntry = null, index = null) {
    const scopeMode = scopeEntry && scopeEntry.scopeMode === 'current-page'
      ? 'current-page'
      : 'entire-file';

    const scope = {
      scopeMode,
      lockStatus: scopeMode === 'current-page' ? 'unresolved' : 'entire-file',
      lockedPageId: null,
      lockedPageName: null,
      warning: null,
      statusReason: null,
      rootNode: document,
    };

    if (scopeMode !== 'current-page') {
      return scope;
    }

    const requestedPageId = FigmaParser.normalizeNodeId(scopeEntry && scopeEntry.requestedPageId);
    const requestedNodeId = FigmaParser.normalizeNodeId(scopeEntry && scopeEntry.requestedNodeId);
    const existingWarning = scopeEntry && scopeEntry.warning;

    if (!requestedPageId && !requestedNodeId) {
      scope.statusReason = FIGMA_SCOPE_REASONS.NO_PAGE_OR_NODE;
      scope.warning = existingWarning || currentPageScopeWarning(scope.statusReason);
      return scope;
    }

    let pageNode = null;
    if (requestedPageId) {
      const matchedNode = index ? index.byId(requestedPageId) : this._findNodeById(document, requestedPageId);
      if (matchedNode && matchedNode.type === 'CANVAS') {
        pageNode = matchedNode;
      }
    }

    if (!pageNode && requestedNodeId) {
      pageNode = index ? index.page : this._findEnclosingPage(document, requestedNodeId);
    }

    if (!pageNode) {
      scope.statusReason = requestedPageId && !requestedNodeId
        ? FIGMA_SCOPE_REASONS.REQUESTED_PAGE_NOT_FOUND
        : FIGMA_SCOPE_REASONS.REQUESTED_NODE_NOT_FOUND;
      scope.warning = existingWarning || currentPageScopeWarning(scope.statusReason);
      return scope;
    }

    scope.lockStatus = 'locked';
    scope.lockedPageId = pageNode.id || null;
    scope.lockedPageName = pageNode.name || null;
    scope.rootNode = pageNode;
    return scope;
  }

  static get extensions() {
    // Figma is URL-based, not file-based
    // This is here for completeness but the parser works differently
    return ['.fig'];
  }

  static get displayName() {
    return 'Figma';
  }

  // =========================================================================
  // AUTO-TRACKING: Discover all Figma files the user has access to
  // =========================================================================

  /**
   * Verify the stored token is valid and get user info.
   * @returns {Promise<{valid: boolean, user?: {id: string, handle: string, email: string}}>}
   */
  async verifyToken(apiBudget = null, options = {}) {
    const token = await this.getStoredToken();
    if (!token) return { valid: false };

    if (!fetch) return { valid: false, error: 'node-fetch not installed' };

    try {
      const userData = await this._fetchAPI('/me', token, apiBudget, {
        ...(options && options.signal ? { signal: options.signal } : {}),
        // PR-7 round 10 (Astra r10 F1): an automatic poll's diagnostic /me
        // is decided when it is sent, as its other requests are.
        ...(options && typeof options.dispatchGate === 'function' ? { dispatchGate: options.dispatchGate } : {}),
      });
      return {
        valid: true,
        user: {
          id: userData.id,
          handle: userData.handle,
          email: userData.email
        }
      };
    } catch (e) {
      return {
        valid: false,
        error: redactFigmaParserText(e.message),
        reason: classifyFigmaParserFailure(e),
        retryAfterMs: getFigmaParserRetryAfterMs(e)
      };
    }
  }

  /**
   * Verify a candidate token before replacing the stored credential.
   * Returns only a privacy-safe result category.
   */
  async verifyTokenCandidate(token, options = {}) {
    const candidate = normalizeToken(token);
    if (!candidate) {
      return { valid: false, reason: 'invalid-token' };
    }
    if (!fetch) return { valid: false, reason: 'request-failed' };

    try {
      // Not reported to the request observer: a candidate that fails, or
      // belongs to another Figma account, changes nothing (Neon B3).
      const me = await this._fetchAPI('/me', candidate, null, {
        observe: false,
        identification: !!(options && options.identification === true),
      });
      // Whose rate limits these are (PR-7 P4): the caller's keyer turns the
      // Figma user id into a keyed digest (an HMAC with a per-install secret,
      // fix round 3).  Only that digest leaves the parser, never the id.
      const userId = me && (typeof me.id === 'string' || typeof me.id === 'number') ? String(me.id) : '';
      let identity = null;
      if (userId && userId.length <= 128 && options && typeof options.identityKey === 'function') {
        try {
          const keyed = options.identityKey(userId);
          identity = typeof keyed === 'string' && /^[0-9a-f]{16}$/.test(keyed) ? keyed : null;
        } catch (_) {
          identity = null;
        }
      }
      return identity ? { valid: true, identity } : { valid: true };
    } catch (error) {
      const reason = Number.isInteger(error && error._crateFigmaApiStatus)
        ? figmaApiFailureReasonFromStatus(error._crateFigmaApiStatus)
        : classifyFigmaParserFailure(error);
      // A 429 carries how long Figma asked Crate to wait (PR-7 fix round 4).
      // Route B r2: a check a live wait kept from being sent says so (it is
      // not a new 429 and records nothing).
      if (reason === 'rate-limited') {
        return {
          valid: false,
          reason,
          retryAfterMs: getFigmaParserRetryAfterMs(error) || null,
          ...(getFigmaDispatchDenial(error) === 'wait' ? { notSent: true } : {}),
        };
      }
      return { valid: false, reason };
    }
  }

  /**
   * Verify that the stored connection can read one explicitly linked Figma
   * file and, for Current Page Only, resolve the requested page or node.
   * This deliberately stops before image discovery or asset downloads.
   *
   * Request plan (plan PR-5.2):
   * - Entire File: `/meta` only (no Tier 1 request).  On 403/404, or for a
   *   token known to lack `/meta` (`options.noMeta`), one `?depth=1`.  A 403
   *   on both asks `/me` once whether the token itself was rejected.
   * - Current Page: `?depth=1` first.  A requested page (or node) that is a
   *   page locks at once.  A nested node is located with a streamed
   *   `?ids=<node>` read that stops as soon as its page is known.
   *
   * @param {string} fileKey
   * @param {{scopeMode?: string, requestedPageId?: string|null, requestedNodeId?: string|null}} scopeEntry
   * @param {{signal?: AbortSignal, noMeta?: boolean, deadlineAt?: number}} options
   * @returns {Promise<{valid: boolean, reason?: string, retryAfterMs?: number|null, scope?: Object,
   *   changeToken?: Object|null, metaUnavailable?: boolean}>}
   */
  async validateTrackedFileScope(fileKey, scopeEntry = null, options = {}) {
    try {
      const token = await this.getStoredToken();
      if (!token) return { valid: false, reason: 'not-connected' };
      if (!fetch) return { valid: false, reason: 'request-failed' };

      const signal = options && options.signal ? options.signal : undefined;
      const deadlineAt = options && Number.isSafeInteger(options.deadlineAt) ? options.deadlineAt : null;
      const quickMs = Math.max(1, Math.min(
        FIGMA_LINK_CHECK_LIMITS.quickTimeoutMs,
        deadlineAt === null ? FIGMA_LINK_CHECK_LIMITS.quickTimeoutMs : deadlineAt - Date.now()
      ));
      const apiBudget = createByteBudget(FIGMA_NETWORK_LIMITS.apiOperationBytes, quickMs);
      const scopeMode = scopeEntry && scopeEntry.scopeMode === 'current-page' ? 'current-page' : 'entire-file';
      // PR-7 round 9: a background check decides each of its requests when
      // it sends it (main's dispatch gate); a user's check has none.
      const dispatchGate = options && typeof options.dispatchGate === 'function' ? options.dispatchGate : null;
      const requestOptions = dispatchGate ? { signal, dispatchGate } : { signal };
      const depthOne = async () => {
        const data = await this._fetchAPI(`/files/${fileKey}?depth=1`, token, apiBudget, requestOptions);
        return {
          data,
          changeToken: normalizeFigmaChangeToken({
            source: 'depth1',
            version: data && data.version,
            touchedAt: data && data.lastModified,
          }),
        };
      };

      if (scopeMode === 'entire-file') {
        let changeToken = null;
        let metaUnavailable = false;
        let metaRefused = false;
        // Route B r2 (§4 rule 2, Neon 3): a 404 on /meta still falls back for
        // this check, but only a 403 followed by a readable depth=1 shows the
        // token lacks the /meta scope.
        let metaScopeMissing = false;
        if (!(options && options.noMeta === true)) {
          try {
            const meta = await this._fetchAPI(`/files/${fileKey}/meta`, token, apiBudget, requestOptions);
            const file = meta && typeof meta.file === 'object' && meta.file ? meta.file : {};
            changeToken = normalizeFigmaChangeToken({ source: 'meta', version: file.version, touchedAt: file.last_touched_at });
            // PR-7 structural round: /meta answered (the only check, besides a
            // read, that ends a stored version refusal).
            return { valid: true, scope: entireFileLinkScope(), changeToken, metaUnavailable: false, metaAnswered: true };
          } catch (metaError) {
            const metaReason = classifyFigmaParserFailure(metaError);
            // 401 and 429 never fall back: the token is bad or Figma is pacing us.
            if (metaReason !== 'access-denied' && metaReason !== 'file-not-found') throw metaError;
            metaUnavailable = true;
            metaRefused = metaReason === 'access-denied';
            metaScopeMissing = metaRefused;
          }
        } else {
          metaScopeMissing = true;
        }
        // PR-7 fix rounds 4 and 5: a caller that may not spend tier 1 (a
        // connect check of a file that is not open) gets no depth=1
        // fallback.  A 403 or 404 on this file's /meta is then a fact about
        // this file only: it is reported as the file being unavailable, and
        // says nothing about whether the token can read /meta (only a
        // readable file whose /meta is refused shows that).
        if (options && options.noDepthFallback === true) {
          if (metaUnavailable) return { valid: false, reason: metaRefused ? 'access-denied' : 'file-not-found' };
          return { valid: true, unverified: true, scope: entireFileLinkScope(), changeToken: null, metaUnavailable: false };
        }
        try {
          ({ changeToken } = await depthOne());
        } catch (depthError) {
          // PR-7 round 9: a depth=1 request refused when it was to be sent
          // (no spendable tier 1 token above the reserve, or the file is not
          // admitted any more) ends the check exactly as a check that could
          // not fall back at all.
          if (isFigmaTier1Deferral(depthError)) {
            // Round 10: the depth=1 was not sent, so only /meta refused the
            // file (its version note, never "no longer accessible").
            if (metaUnavailable) return { valid: false, reason: metaRefused ? 'access-denied' : 'file-not-found', depthNotSent: true };
            return { valid: true, unverified: true, scope: entireFileLinkScope(), changeToken: null, metaUnavailable: true };
          }
          // 403 on both version requests: ask /me once whether the token
          // itself was rejected (as scans do).
          if (metaRefused && classifyFigmaParserFailure(depthError) === 'access-denied') {
            try {
              await this._fetchAPI('/me', token, apiBudget, requestOptions);
            } catch (meError) {
              // As autoTrackScan and figma:connect: /me answering 401 or 403
              // means the token itself is rejected (Neon B3).
              const meReason = classifyFigmaParserFailure(meError);
              if (meReason === 'invalid-token' || meReason === 'access-denied') {
                return { valid: false, reason: 'invalid-token', retryAfterMs: null };
              }
            }
          }
          throw depthError;
        }
        return { valid: true, scope: entireFileLinkScope(), changeToken, metaUnavailable: metaScopeMissing };
      }

      const requestedPageId = FigmaParser.normalizeNodeId(scopeEntry && scopeEntry.requestedPageId);
      const requestedNodeId = FigmaParser.normalizeNodeId(scopeEntry && scopeEntry.requestedNodeId);
      const unresolved = (statusReason) => ({
        valid: false,
        reason: statusReason,
        scope: {
          scopeMode: 'current-page',
          lockStatus: 'unresolved',
          lockedPageId: null,
          lockedPageName: null,
          statusReason,
        },
      });
      if (!requestedPageId && !requestedNodeId) return unresolved(FIGMA_SCOPE_REASONS.NO_PAGE_OR_NODE);

      // PR-7 round 9: a tier 1 request refused when it was to be sent leaves
      // the page unverified, as a check that may not spend tier 1 does: no
      // page or node is reported missing, and nothing else is sent.
      const unverifiedPage = (changeToken = null) => ({
        valid: true,
        unverified: true,
        scope: { scopeMode: 'current-page', lockStatus: 'unresolved', lockedPageId: null, lockedPageName: null, statusReason: null },
        changeToken,
        metaUnavailable: false,
      });
      let depthResult;
      try {
        depthResult = await depthOne();
      } catch (depthError) {
        if (isFigmaTier1Deferral(depthError)) return unverifiedPage();
        throw depthError;
      }
      const { data, changeToken } = depthResult;
      const pages = new Map();
      const documentChildren = data && data.document && Array.isArray(data.document.children)
        ? data.document.children
        : [];
      for (const child of documentChildren) {
        if (child && child.type === 'CANVAS' && typeof child.id === 'string' && !pages.has(child.id)) {
          pages.set(child.id, typeof child.name === 'string' ? child.name : null);
        }
      }
      const locked = (pageId, pageName) => ({
        valid: true,
        scope: {
          scopeMode: 'current-page',
          lockStatus: 'locked',
          lockedPageId: pageId,
          lockedPageName: pageName,
          statusReason: null,
        },
        changeToken,
      });
      // A requested page counts only when it is a page, as in _resolveScopeRoot.
      if (requestedPageId && pages.has(requestedPageId)) return locked(requestedPageId, pages.get(requestedPageId));
      if (requestedNodeId && pages.has(requestedNodeId)) return locked(requestedNodeId, pages.get(requestedNodeId));
      if (!requestedNodeId) return unresolved(FIGMA_SCOPE_REASONS.REQUESTED_PAGE_NOT_FOUND);

      let location;
      try {
        location = await this._locateNodePageByStream(fileKey, token, requestedNodeId, { signal, deadlineAt, dispatchGate });
      } catch (lookupError) {
        // The node lookup is a second tier 1 request; it takes its own token.
        if (isFigmaTier1Deferral(lookupError)) return unverifiedPage(changeToken);
        throw lookupError;
      }
      if (location.status !== 'located') return unresolved(FIGMA_SCOPE_REASONS.REQUESTED_NODE_NOT_FOUND);
      const pageName = typeof location.pageName === 'string'
        ? location.pageName
        : (pages.has(location.pageId) ? pages.get(location.pageId) : null);
      return locked(location.pageId, pageName);
    } catch (error) {
      return {
        valid: false,
        reason: classifyFigmaParserFailure(error),
        retryAfterMs: getFigmaParserRetryAfterMs(error),
      };
    }
  }

  /**
   * Finds the page that encloses a node with a streamed `?ids=<node>` read
   * (no depth) through the reader process.  The read stops as soon as the
   * page is known; the token never reaches the reader.
   * @private
   * @returns {Promise<{status: 'located', pageId: string, pageName: string|null}|{status: 'not-found'}>}
   */
  async _locateNodePageByStream(fileKey, token, nodeId, { signal = null, deadlineAt = null, dispatchGate = null } = {}) {
    const endpoint = `/files/${fileKey}?ids=${encodeURIComponent(nodeId)}`;
    // PR-7 round 9: a background check's lookup is decided when it is sent.
    const dispatch = createFigmaDispatch(dispatchGate);
    const scopeEntry = { scopeMode: 'current-page', requestedPageId: null, requestedNodeId: nodeId };
    let located = null;
    const local = new AbortController();
    // The early stop aborts this child signal; the caller's tracker still
    // counts the request, so identical checks never overlap (Neon B1).
    linkTrackedFigmaNetworkSignal(local.signal, signal);
    const onCallerAbort = () => local.abort();
    if (signal) {
      if (signal.aborted) local.abort();
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const reader = startFigmaReader(scopeEntry, {
      deadlineAt,
      // #372's reader abort: the caller's abort (and the early stop) end the
      // reader at any point.
      signal: local.signal,
      locateNodeId: nodeId,
      onLocated: (page) => {
        if (located) return;
        located = page;
        // The page is known: stop reading.
        local.abort();
      },
    });
    const fromSummary = (summary) => (
      summary && summary.scope && summary.scope.lockStatus === 'locked' && typeof summary.scope.lockedPageId === 'string'
        ? { status: 'located', pageId: summary.scope.lockedPageId, pageName: summary.scope.lockedPageName || null }
        : { status: 'not-found' }
    );
    try {
      // Subclasses that supply documents through _fetchAPI (the parser test
      // seam) have them serialized and read through the same reader.
      if (this._fetchAPI !== FigmaParser.prototype._fetchAPI) {
        const data = await this._fetchAPI(endpoint, token, null, dispatchGate ? { signal: local.signal, dispatchGate } : { signal: local.signal });
        const bytes = Buffer.from(JSON.stringify(data), 'utf8');
        for (let offset = 0; offset < bytes.length && !located; offset += FIGMA_LINK_CHECK_LIMITS.seamPieceBytes) {
          await reader.write(bytes.subarray(offset, offset + FIGMA_LINK_CHECK_LIMITS.seamPieceBytes));
        }
        if (located) return { status: 'located', ...located };
        const summary = await reader.end();
        return located ? { status: 'located', ...located } : fromSummary(summary);
      }
      const { response, errorBody } = await fetchStreamWithLimits({
        fetchImpl: figmaDispatchFetch(observedFigmaFetch, dispatch),
        url: `${FIGMA_API_BASE}${endpoint}`,
        headers: { 'X-Figma-Token': token },
        signal: local.signal,
        firstByteTimeoutMs: FIGMA_LINK_CHECK_LIMITS.nodeFirstByteTimeoutMs,
        stallTimeoutMs: FIGMA_STREAM_LIMITS.stallTimeoutMs,
        maxDecodedBytes: FIGMA_STREAM_LIMITS.maxDecodedBytes,
        deadlineAt,
        errorBodyBytes: FIGMA_ERROR_BODY_BYTES,
        onChunk: chunk => reader.write(chunk),
      });
      if (!response.ok) throw figmaHttpFailureError(endpoint, response, errorBody, null);
      if (located) return { status: 'located', ...located };
      const summary = await reader.end();
      return located ? { status: 'located', ...located } : fromSummary(summary);
    } catch (error) {
      if (located) return { status: 'located', ...located };
      if (dispatch && dispatch.denial) throw figmaDispatchDenialError(endpoint, dispatch.denial);
      throw figmaStreamReadFailure(error, endpoint);
    } finally {
      reader.abort();
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    }
  }

  /**
   * Get team info for a known team ID.
   * NOTE: The Figma /v1/me endpoint does NOT return team_id (despite earlier assumptions).
   * Team IDs must be provided by the user from their Figma team URL.
   *
   * @param {string} teamId - Team ID (from URL: figma.com/files/team/{teamId}/...)
   * @returns {Promise<{id: string, name: string}|null>}
   */
  async getTeamInfo(teamId) {
    const token = await this.getStoredToken();
    if (!token || !fetch || !teamId) return null;

    try {
      const teamData = await this._fetchAPI(`/teams/${teamId}`, token);
      if (teamData && teamData.name) {
        return { id: teamId, name: teamData.name };
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Get all projects in a team.
   * @param {string} teamId
   * @returns {Promise<Array<{id: string, name: string}>>}
   */
  async getTeamProjects(teamId) {
    const token = await this.getStoredToken();
    if (!token || !fetch) return [];

    try {
      const data = await this._fetchAPI(`/teams/${teamId}/projects`, token);
      return (data.projects || []).map(p => ({ id: p.id, name: p.name }));
    } catch (e) {
      return [];
    }
  }

  /**
   * Get all files in a project.
   * @param {string} projectId
   * @returns {Promise<Array<{key: string, name: string, lastModified: string, thumbnailUrl: string}>>}
   */
  async getProjectFiles(projectId) {
    const token = await this.getStoredToken();
    if (!token || !fetch) return [];

    try {
      const data = await this._fetchAPI(`/projects/${projectId}/files`, token);
      return (data.files || []).map(f => ({
        key: f.key,
        name: f.name,
        lastModified: f.last_modified,
        thumbnailUrl: f.thumbnail_url
      }));
    } catch (e) {
      return [];
    }
  }

  /**
   * Get metadata for a single Figma file by its key.
   * Works on ALL Figma plans (free, starter, professional).
   *
   * @param {string} fileKey - Figma file key
   * @returns {Promise<{key: string, name: string, lastModified: string, lastModifiedMs: number}|null>}
   */
  async getFileMetadata(fileKey, diagnostic = null, apiBudget = null, options = {}) {
    const token = options && typeof options.token === 'string' ? options.token : await this.getStoredToken();
    if (!token || !fetch) return null;
    const requestOptions = options && options.signal ? { signal: options.signal } : {};
    // PR-7 round 9: an automatic poll decides each request when it is sent.
    if (options && typeof options.dispatchGate === 'function') requestOptions.dispatchGate = options.dispatchGate;

    const fromFile = (data, changeToken, extra = {}) => ({
      key: fileKey,
      name: data && data.name,
      lastModified: data && data.lastModified,
      lastModifiedMs: new Date(data && data.lastModified).getTime(),
      thumbnailUrl: (data && data.thumbnailUrl) || null,
      projectName: 'Tracked File',
      teamName: 'Manual',
      changeToken,
      ...extra
    });
    const depthOneMetadata = async (metaUnavailable) => {
      const data = await this._fetchAPI(`/files/${fileKey}?depth=1`, token, apiBudget, requestOptions);
      return fromFile(data, normalizeFigmaChangeToken({
        source: 'depth1',
        version: data && data.version,
        touchedAt: data && data.lastModified
      }), metaUnavailable ? { metaUnavailable: true } : {});
    };
    const recordFailure = (error, priorError = null) => {
      console.error(
        `[crate][figma] getFileMetadata error identifierPresent=${!!fileKey}:`,
        redactFigmaParserText(error && error.message)
      );
      if (diagnostic && typeof diagnostic === 'object') {
        diagnostic.metadataFailureReason = isFigmaInvalidTokenFailure(error)
          ? 'invalid-token'
          : classifyFigmaParserFailure(error);
        diagnostic.retryAfterMs = Math.max(
          getFigmaParserRetryAfterMs(priorError) || 0,
          getFigmaParserRetryAfterMs(error) || 0,
          getFigmaScanRetryAfterMs(apiBudget) || 0
        ) || null;
      }
      return null;
    };

    // A token known to lack /meta goes straight to the (paced) depth=1 source.
    if (options && options.noMeta === true) {
      // PR-7 fix round 6: except a file that must get no tier 1 request
      // now.  Its version is not checked, and nothing is sent.
      if (options.noDepthFallback === true) {
        if (diagnostic && typeof diagnostic === 'object') {
          diagnostic.metadataFailureReason = 'not-checked';
          diagnostic.metadataRefused = true;
        }
        return null;
      }
      try {
        return await depthOneMetadata(true);
      } catch (e) {
        // PR-7 round 9: a depth=1 refused when it was to be sent is a version
        // that was not checked, as above; nothing was sent.
        if (isFigmaTier1Deferral(e)) {
          if (diagnostic && typeof diagnostic === 'object') {
            diagnostic.metadataFailureReason = 'not-checked';
            diagnostic.metadataRefused = true;
          }
          return null;
        }
        return recordFailure(e);
      }
    }

    try {
      // /meta is Tier 3: version and last-touched time without the document.
      const data = await this._fetchAPI(`/files/${fileKey}/meta`, token, apiBudget, requestOptions);
      const file = data && typeof data.file === 'object' && data.file ? data.file : {};
      return {
        key: fileKey,
        name: file.name,
        lastModified: file.last_touched_at || null,
        lastModifiedMs: new Date(file.last_touched_at).getTime(),
        thumbnailUrl: file.thumbnail_url || null,
        projectName: 'Tracked File',
        teamName: 'Manual',
        changeToken: normalizeFigmaChangeToken({
          source: 'meta',
          version: file.version,
          touchedAt: file.last_touched_at
        }),
        // PR-7 round 9: this file's own /meta answered (main keeps that even
        // when a later file's request is told to wait).
        metaAnswered: true
      };
    } catch (metaErr) {
      const metaReason = isFigmaInvalidTokenFailure(metaErr) ? 'invalid-token' : classifyFigmaParserFailure(metaErr);
      // 401 and 429 never fall back: the token is bad or Figma is pacing us.
      if (
        metaReason === 'invalid-token' ||
        metaReason === 'rate-limited' ||
        getFigmaParserRetryAfterMs(metaErr) ||
        isFigmaScanRateLimited(apiBudget)
      ) {
        return recordFailure(metaErr);
      }
      if (metaReason !== 'access-denied' && metaReason !== 'file-not-found') {
        return recordFailure(metaErr);
      }
      // A low seat's timer never spends a Tier 1 request on the fallback.
      // The refusal is noted for the read decision (PR-7 fix round 6).
      if (options && options.noDepthFallback === true) {
        if (diagnostic && typeof diagnostic === 'object') diagnostic.metadataRefused = true;
        return recordFailure(metaErr);
      }
      // 403/404 on /meta: try the Tier 1 depth=1 source once.  Route B r2
      // (§4 rule 2, Neon 3): only a 403 marks the token as lacking /meta.
      try {
        return await depthOneMetadata(metaReason === 'access-denied');
      } catch (e) {
        // PR-7 round 9: refused when it was to be sent: exactly as a file
        // that gets no fallback (nothing was sent).
        if (isFigmaTier1Deferral(e)) {
          if (diagnostic && typeof diagnostic === 'object') diagnostic.metadataRefused = true;
          return recordFailure(metaErr);
        }
        return recordFailure(e, metaErr);
      }
    }
  }


  /**
   * Discover Figma files the user has access to.
   *
   * Two modes:
   *   1. Team-based discovery (requires Professional+ plan): provide teamIds
   *   2. Direct file tracking (works on ALL plans): provide fileKeys
   *
   * NOTE: The Figma /v1/me endpoint does NOT return team_id.
   * There is no API to list a user's files without a team_id.
   * Team IDs must be provided by the user from their Figma team URL.
   *
   * @param {Object} options
   * @param {number} [options.sinceMs] - Only include files modified after this timestamp (ms)
   * @param {number} [options.maxAgeDays=7] - If sinceMs not provided, look back this many days
   * @param {string[]} [options.teamIds=[]] - Team IDs to scan (Professional+ plan required)
   * @param {string[]} [options.fileKeys=[]] - Individual file keys to check (works on ALL plans)
   * @returns {Promise<Array<{key: string, name: string, lastModified: string, projectName: string, teamName: string}>>}
   */
  async discoverRecentFiles(options = {}) {
    const token = typeof options.token === 'string' ? options.token : await this.getStoredToken();
    if (!token || !fetch) return { recentFiles: [], errors: ['No token or fetch available'] };

    const sinceMs = options.sinceMs || (Date.now() - (options.maxAgeDays || 7) * 24 * 60 * 60 * 1000);
    const teamIds = options.teamIds || [];
    const fileKeys = Array.from(new Set((options.fileKeys || []).filter(key => typeof key === 'string' && key.trim())));
    const recentFiles = [];
    const requestOptions = options.signal ? { signal: options.signal } : {};
    // PR-7 round 10 (Sol S10-1): team discovery is decided when each request
    // is sent too.
    if (typeof options.dispatchGate === 'function') requestOptions.dispatchGate = options.dispatchGate;
    const apiBudget = options.apiBudget || createByteBudget(
      FIGMA_NETWORK_LIMITS.apiOperationBytes,
      FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
    );
    const errors = [];
    const candidateDiagnostics = [];
    const seenKeys = new Set();
    const trackedKeySet = new Set(fileKeys);
    const trackedKeyIndex = new Map(fileKeys.map((key, index) => [key, index]));

    const mergeDiscoverySources = (existingSource, nextSource) => {
      const parts = new Set([
        ...(existingSource ? String(existingSource).split('+') : []),
        ...(nextSource ? String(nextSource).split('+') : [])
      ].filter(Boolean));
      return parts.size > 0 ? Array.from(parts).join('+') : undefined;
    };

    const upsertRecentFile = (fileRecord, { isTracked = false, discoverySource } = {}) => {
      if (!fileRecord || !fileRecord.key) return null;

      const existingIndex = recentFiles.findIndex(file => file.key === fileRecord.key);
      if (existingIndex >= 0) {
        const existing = recentFiles[existingIndex];
        if (!existing.name && fileRecord.name) existing.name = fileRecord.name;
        if (!existing.lastModified && fileRecord.lastModified) existing.lastModified = fileRecord.lastModified;
        if (!Number.isFinite(existing.lastModifiedMs) && Number.isFinite(fileRecord.lastModifiedMs)) {
          existing.lastModifiedMs = fileRecord.lastModifiedMs;
        }
        if (!existing.thumbnailUrl && fileRecord.thumbnailUrl) existing.thumbnailUrl = fileRecord.thumbnailUrl;
        if (!existing.projectId && fileRecord.projectId) existing.projectId = fileRecord.projectId;
        if (!existing.projectName && fileRecord.projectName) existing.projectName = fileRecord.projectName;
        if (!existing.teamId && fileRecord.teamId) existing.teamId = fileRecord.teamId;
        if (!existing.teamName && fileRecord.teamName) existing.teamName = fileRecord.teamName;
        if (!existing.changeToken && Object.hasOwn(fileRecord, 'changeToken')) existing.changeToken = fileRecord.changeToken;
        if (fileRecord.metaUnavailable === true) existing.metaUnavailable = true;
        if (fileRecord.metaAnswered === true) existing.metaAnswered = true;
        if (existing.trackedIndex == null && fileRecord.trackedIndex != null) existing.trackedIndex = fileRecord.trackedIndex;
        existing.isTracked = existing.isTracked || isTracked;
        existing.discoverySource = mergeDiscoverySources(existing.discoverySource, discoverySource);
        return existing;
      }

      const record = {
        ...fileRecord,
        isTracked,
        discoverySource,
      };
      recentFiles.push(record);
      seenKeys.add(fileRecord.key);
      return record;
    };

    try {
      // --- Method 1: Team-based discovery (Professional+ plan) ---
      for (const teamId of teamIds) {
        if (isFigmaScanRateLimited(apiBudget)) break;
        let teamName = 'Team';
        try {
          const teamData = await this._fetchAPI(`/teams/${teamId}`, token, apiBudget, requestOptions);
          teamName = teamData.name || teamName;
        } catch (e) {
          // A rejected token fails every team the same way.
          if (isFigmaInvalidTokenFailure(e)) {
            candidateDiagnostics.push({ metadataStatus: 'failed', metadataFailureReason: 'invalid-token' });
            errors.push({ type: 'auth', message: 'Figma token invalid or not set' });
            break;
          }
          const safeMessage = redactFigmaParserText(e.message);
          const hint = figmaParserText(e).toLowerCase().includes('not found')
            ? 'Team not found or not accessible via API. If this is a personal workspace, paste a direct Figma file URL instead.'
            : safeMessage;
          const msg = `Cannot access the configured Figma team: ${hint}`;
          console.warn(`[crate][figma] ${msg}`);
          errors.push(msg);
          if (isFigmaScanRateLimited(apiBudget)) break;
          continue;
        }

        let projects = [];
        try {
          const projectsData = await this._fetchAPI(`/teams/${teamId}/projects`, token, apiBudget, requestOptions);
          projects = projectsData.projects || [];
        } catch (e) {
          const msg = `Cannot list projects for the configured Figma team: ${redactFigmaParserText(e.message)}`;
          console.warn(`[crate][figma] ${msg}`);
          errors.push(msg);
          if (isFigmaScanRateLimited(apiBudget)) break;
          continue;
        }

        for (const project of projects) {
          if (isFigmaScanRateLimited(apiBudget)) break;
          try {
            const filesData = await this._fetchAPI(`/projects/${project.id}/files`, token, apiBudget, requestOptions);
            const files = filesData.files || [];

            for (const file of files) {
              if (seenKeys.has(file.key)) continue;
              const lastModifiedMs = new Date(file.last_modified).getTime();
              if (lastModifiedMs >= sinceMs) {
                upsertRecentFile({
                  key: file.key,
                  name: file.name,
                  lastModified: file.last_modified,
                  lastModifiedMs,
                  thumbnailUrl: file.thumbnail_url,
                  projectId: project.id,
                  projectName: project.name,
                  teamId,
                  teamName
                }, {
                  isTracked: trackedKeySet.has(file.key),
                  discoverySource: 'team'
                });
              }
            }
          } catch (e) {
            errors.push(`Error listing files in a Figma project: ${redactFigmaParserText(e.message)}`);
            if (isFigmaScanRateLimited(apiBudget)) break;
          }
        }
      }

      // --- Method 2: Direct file tracking (ALL plans, authoritative) ---
      // PR-7 fix round 6: files that get no depth=1 fallback in this scan,
      // whatever the scan-wide setting.
      const noDepthFallbackKeys = new Set(Array.isArray(options.noDepthFallbackKeys) ? options.noDepthFallbackKeys : []);
      for (const [trackedIndex, fileKey] of fileKeys.entries()) {
        if (isFigmaScanRateLimited(apiBudget)) break;
        const candidateDiagnostic = {
          metadataStatus: 'not-attempted'
        };
        const meta = await this.getFileMetadata(fileKey, candidateDiagnostic, apiBudget, {
          token,
          signal: options.signal || null,
          noMeta: options.noMeta === true,
          noDepthFallback: options.noDepthFallback === true || noDepthFallbackKeys.has(fileKey),
          dispatchGate: typeof options.dispatchGate === 'function' ? options.dispatchGate : null
        });
        if (meta) {
          candidateDiagnostic.metadataStatus = 'success';
          candidateDiagnostics.push(candidateDiagnostic);
          upsertRecentFile({
            ...meta,
            trackedIndex
          }, {
            isTracked: true,
            discoverySource: 'tracked'
          });
          console.log(
            `[crate][figma] tracked file identifierPresent=${!!fileKey}: lastModifiedMs=${meta.lastModifiedMs} included=yes reason=direct-tracked authoritative`
          );
          continue;
        }

        candidateDiagnostic.metadataStatus = 'failed';
        candidateDiagnostics.push(candidateDiagnostic);
        upsertRecentFile({
          key: fileKey,
          name: `Tracked File ${trackedKeyIndex.get(fileKey) != null ? trackedKeyIndex.get(fileKey) + 1 : ''}`.trim(),
          lastModified: null,
          lastModifiedMs: Number.NEGATIVE_INFINITY,
          thumbnailUrl: null,
          projectName: 'Tracked File',
          teamName: 'Manual',
          trackedIndex,
          // The version check did not answer (PR-7 fix round 6), and whether
          // Figma refused it with no depth=1 fallback sent: the read decision
          // is told so.
          metadataFailed: true,
          ...(candidateDiagnostic.metadataRefused === true ? { metadataRefused: true } : {})
        }, {
          isTracked: true,
          discoverySource: 'tracked'
        });
        errors.push('Metadata fetch failed for a tracked Figma file; proceeding to extraction anyway.');
        console.log(
          `[crate][figma] tracked file identifierPresent=${!!fileKey}: lastModifiedMs=unknown included=yes reason=metadata unavailable; forcing scan`
        );
        if (candidateDiagnostic.retryAfterMs || isFigmaScanRateLimited(apiBudget)) break;
        // A rejected token fails every file the same way; stop here.
        if (candidateDiagnostic.metadataFailureReason === 'invalid-token') break;
      }

      // Sort tracked files first (authoritative), then most-recent non-tracked files.
      recentFiles.sort((a, b) => {
        if (!!a.isTracked !== !!b.isTracked) return a.isTracked ? -1 : 1;
        if (a.isTracked && b.isTracked) {
          return (a.trackedIndex ?? Number.MAX_SAFE_INTEGER) - (b.trackedIndex ?? Number.MAX_SAFE_INTEGER);
        }
        const aLastModified = Number.isFinite(a.lastModifiedMs) ? a.lastModifiedMs : Number.NEGATIVE_INFINITY;
        const bLastModified = Number.isFinite(b.lastModifiedMs) ? b.lastModifiedMs : Number.NEGATIVE_INFINITY;
        return bLastModified - aLastModified;
      });

      return {
        recentFiles,
        errors: redactFigmaParserIssues(errors),
        candidateDiagnostics,
        retryAfterMs: getFigmaScanRetryAfterMs(apiBudget)
      };
    } catch (e) {
      console.error('[crate][figma] discoverRecentFiles error:', redactFigmaParserText(e.message));
      errors.push(`discoverRecentFiles failed: ${redactFigmaParserText(e.message)}`);
      return {
        recentFiles,
        errors: redactFigmaParserIssues(errors),
        candidateDiagnostics,
        retryAfterMs: getFigmaScanRetryAfterMs(apiBudget)
      };
    }
  }

  /**
   * Extract image assets from a Figma file by its key.
   * Returns CDN URLs that can be downloaded.
   *
   * @param {string} fileKey - Figma file key
   * @returns {Promise<Array<{url: string, nodeId: string, name: string}>>}
   */
  /**
   * Current Page reads only its page (PR-3b-3, plan PR-3 item 2): a streamed
   * `?ids=<page>` when the page is known, otherwise `?ids=<node>` to find the
   * node's page and then the page.  Components referenced from the page but
   * not in it are looked up with /nodes (§5.3).  Entire File, the parser test
   * seam, and any page-scoped request Figma rejects (404, or 400 without a
   * size or timeout keyword) read the whole document as before.
   * @private
   */
  async _readScopedDocumentSummary(fileKey, token, scopeEntry, apiBudget, options = {}) {
    const isCurrentPage = scopeEntry && scopeEntry.scopeMode === 'current-page';
    if (!isCurrentPage || this._fetchAPI !== FigmaParser.prototype._fetchAPI) {
      return this._readFigmaDocumentSummary(fileKey, token, scopeEntry, apiBudget, options);
    }
    const requestedPageId = FigmaParser.normalizeNodeId(scopeEntry.requestedPageId);
    const requestedNodeId = FigmaParser.normalizeNodeId(scopeEntry.requestedNodeId);
    const warning = typeof scopeEntry.warning === 'string' ? scopeEntry.warning : null;
    if (!requestedPageId && !requestedNodeId) {
      // Nothing to scope to: the same unresolved result, without a read.
      const scope = this._resolveScopeRoot(null, scopeEntry);
      delete scope.rootNode;
      return { scope, version: null, imageRefs: [], refNames: {}, imageNodeIds: [], exportNodeIds: [], nodeNames: {}, missingNodeIds: [], remoteIds: [] };
    }
    const knownPageId = requestedPageId ||
      FigmaParser.normalizeNodeId(scopeEntry.knownPageId) ||
      FigmaParser.normalizeNodeId(scopeEntry.lockedPageId);
    const readPage = (pageId, extra = {}) => this._streamFigmaSummary(
      `/files/${fileKey}?ids=${encodeURIComponent(pageId)}`,
      token,
      { scopeMode: 'current-page', requestedPageId: pageId, requestedNodeId: null, warning, ...extra },
      apiBudget,
      options
    );
    try {
      let pageSummary = null;
      if (knownPageId) {
        const confirmNode = !requestedPageId && !!requestedNodeId;
        const summary = await readPage(knownPageId, confirmNode ? { requestedNodeId, confirmNode: true } : {});
        // A page from the link stands as answered (found or not found).  A
        // page from stored state must still hold the node; if not, the
        // node's page is resolved again.
        if (requestedPageId) pageSummary = summary;
        else if (summary.scope.lockStatus === 'locked' && summary.nodeOnPage === true) pageSummary = summary;
      }
      if (!pageSummary) {
        const nodeSummary = await this._streamFigmaSummary(
          `/files/${fileKey}?ids=${encodeURIComponent(requestedNodeId)}`,
          token,
          { scopeMode: 'current-page', requestedPageId: null, requestedNodeId, warning },
          apiBudget,
          options
        );
        if (nodeSummary.scope.lockStatus !== 'locked' || nodeSummary.requestedNodeIsPage) {
          // Not found (today's reason), or the node is the page itself.
          pageSummary = nodeSummary;
        } else {
          // The first answer only locates the page to request. Resolve the
          // node again in that page's revision in case it moved or vanished.
          pageSummary = await readPage(nodeSummary.scope.lockedPageId, { requestedPageId: null, requestedNodeId });
        }
      }
      if (pageSummary.scope.lockStatus !== 'locked') return pageSummary;
      return await this._resolveComponentLookups(fileKey, token, pageSummary, scopeEntry, apiBudget, options);
    } catch (error) {
      if (isFigmaScopedRequestRejected(error)) {
        return this._readFigmaDocumentSummary(fileKey, token, scopeEntry, apiBudget, options);
      }
      throw error;
    }
  }

  /**
   * Looks up components referenced from a page read but not in it (§5.3).
   * Absent (null or missing) and remote ids are skipped, as the full walk
   * skips them.  Any other failure is recorded as `lookupFailure`, which
   * leaves the file INCOMPLETE.  Over 100 missing ids: one full read instead.
   * @private
   */
  async _resolveComponentLookups(fileKey, token, pageSummary, scopeEntry, apiBudget, options = {}) {
    const remote = new Set(Array.isArray(pageSummary.remoteIds) ? pageSummary.remoteIds : []);
    let missing = new Set((Array.isArray(pageSummary.missingNodeIds) ? pageSummary.missingNodeIds : []).filter(id => !remote.has(id)));
    if (missing.size === 0) return pageSummary;
    const version = normalizeFigmaChangeToken({ source: 'meta', version: pageSummary.version })?.version;
    const incomplete = { ...pageSummary, lookupFailure: { reason: 'incomplete', retryAfterMs: null } };
    if (!version) return incomplete;
    const lockedPageId = pageSummary.scope.lockedPageId;
    if (missing.size > FIGMA_LOOKUP_FULL_READ_THRESHOLD) {
      try {
        const full = await this._readFigmaDocumentSummary(fileKey, token, {
          scopeMode: 'current-page',
          requestedPageId: lockedPageId,
          requestedNodeId: null,
          warning: typeof scopeEntry.warning === 'string' ? scopeEntry.warning : null,
        }, apiBudget, options);
        if (full.scope.lockStatus !== 'locked' || full.scope.lockedPageId !== lockedPageId || full.version !== version) {
          return incomplete;
        }
        return { ...full, readStrategy: 'full-for-lookups' };
      } catch (error) {
        // A refused or fused full read falls back to batched lookups.
        if (!isFigmaRefusal(error)) throw error;
      }
    }
    const imageRefs = Array.isArray(pageSummary.imageRefs) ? pageSummary.imageRefs.slice() : [];
    const seenRefs = new Set(imageRefs);
    const refNames = { ...(pageSummary.refNames || {}) };
    const asked = new Set();
    let lookupFailure = null;
    for (let round = 0; round < FIGMA_LOOKUP_MAX_ROUNDS && missing.size > 0 && !lookupFailure; round++) {
      const ids = [...missing].filter(id => !asked.has(id) && !remote.has(id));
      missing = new Set();
      for (const id of ids) asked.add(id);
      for (const batch of figmaLookupBatches(ids)) {
        const answer = await this._lookupFigmaNodes(fileKey, token, batch, version, apiBudget, options);
        if (answer.failure) {
          lookupFailure = answer.failure;
          break;
        }
        for (const ref of answer.imageRefs) {
          if (seenRefs.has(ref)) {
            if (refNames[ref]?.gifOnly && !answer.refNames[ref]?.gifOnly) refNames[ref] = answer.refNames[ref];
            continue;
          }
          seenRefs.add(ref);
          imageRefs.push(ref);
          if (answer.refNames && Object.hasOwn(answer.refNames, ref)) tree.setOwn(refNames, ref, answer.refNames[ref]);
        }
        for (const id of answer.remoteIds) remote.add(id);
        for (const id of answer.missingNodeIds) {
          if (!asked.has(id) && !remote.has(id)) missing.add(id);
        }
      }
    }
    for (const id of [...missing]) if (asked.has(id) || remote.has(id)) missing.delete(id);
    if (!lookupFailure && missing.size > 0) lookupFailure = { reason: 'incomplete', retryAfterMs: null };
    return {
      ...pageSummary,
      imageRefs,
      refNames,
      lookedUpIdCount: asked.size,
      ...(lookupFailure ? { lookupFailure } : {}),
    };
  }

  // A 400/404 may reject the revision itself. Only a successful answer
  // for this exact page version can establish which components are absent.
  async _lookupFigmaNodes(fileKey, token, ids, version, apiBudget, options) {
    const endpoint = `/files/${fileKey}/nodes?version=${encodeURIComponent(version)}&ids=${ids.map(id => encodeURIComponent(id)).join(',')}`;
    try {
      const summary = await this._streamFigmaSummary(endpoint, token, { envelope: 'nodes', lookupIds: ids }, apiBudget, options);
      if (summary.version !== version) {
        // A newer reply still establishes that the page is out of date,
        // even though none of these components can be used with it.
        options.onDocumentVersion?.(summary.version);
        return { failure: { reason: 'incomplete', retryAfterMs: null } };
      }
      return summary;
    } catch (error) {
      return {
        failure: {
          reason: classifyFigmaParserFailure(error),
          retryAfterMs: getFigmaParserRetryAfterMs(error),
        },
      };
    }
  }

  /**
   * Reads /files/{key} as a stream through the reader process and returns
   * its summary: the resolved scope, image refs and render candidates.  The
   * main process never buffers or parses the document.
   * @private
   */
  async _readFigmaDocumentSummary(fileKey, token, scopeEntry, apiBudget, options = {}) {
    const endpoint = `/files/${fileKey}`;
    const signal = options && options.signal ? options.signal : null;
    // Subclasses that supply documents through _fetchAPI (the parser test
    // seam) have them serialized and read through the same reader.
    if (this._fetchAPI !== FigmaParser.prototype._fetchAPI) {
      // PR-7 round 10: an automatic read's document request is decided when
      // it is sent (the seam's call is otherwise unchanged).
      const data = options && typeof options.dispatchGate === 'function'
        ? await this._fetchAPI(endpoint, token, apiBudget, { dispatchGate: options.dispatchGate })
        : await this._fetchAPI(endpoint, token, apiBudget);
      const reader = startFigmaReader(scopeEntry, { signal });
      try {
        await reader.write(Buffer.from(JSON.stringify(data), 'utf8'));
        const summary = await reader.end();
        options.onDocumentVersion?.(summary.version);
        return summary;
      } catch (error) {
        reader.abort();
        if (error && error._crateFigmaReaderSafe) {
          throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
            reason: error.reason === 'too-large' ? 'too-large' : 'reader-failed',
            endpointCategory: figmaEndpointCategory(endpoint)
          });
        }
        throw error;
      }
    }

    return this._streamFigmaSummary(endpoint, token, scopeEntry, apiBudget, options);
  }

  /**
   * Streams one Figma response (a document, a page-scoped document or a
   * /nodes envelope) through a reader process and returns its summary.
   * @private
   */
  async _streamFigmaSummary(endpoint, token, scopeEntry, apiBudget, options = {}) {
    const signal = options && options.signal ? options.signal : null;
    const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;
    assertFigmaScanNotRateLimited(apiBudget, endpoint);
    // The document stream has no whole-scan deadline: only its per-request
    // limits (first byte, stall, the decoded fuse) and the reader's own
    // waits bound it.  A caller may still pass an explicit deadline.
    const deadlineAt = options && Number.isSafeInteger(options.deadlineAt) ? options.deadlineAt : null;
    // PR-7 round 10 (Astra r10 F1, Sol S10-1): an automatic read's every
    // send, the retry included, is decided when it is sent.
    const dispatchGate = options && typeof options.dispatchGate === 'function' ? options.dispatchGate : null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        if (deadlineAt != null && Date.now() + FIGMA_STREAM_RETRY_DELAY_MS >= deadlineAt) break;
        await abortableFigmaDelay(FIGMA_STREAM_RETRY_DELAY_MS, signal);
      }
      if (signal && signal.aborted) {
        throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
          reason: 'timeout',
          endpointCategory: figmaEndpointCategory(endpoint)
        });
      }
      // No request is sent once the scan's time is up.
      if (deadlineAt != null && Date.now() >= deadlineAt) break;
      const reader = startFigmaReader(scopeEntry, { deadlineAt, signal });
      const dispatch = createFigmaDispatch(dispatchGate);
      try {
        const { response, errorBody } = await fetchFigmaSummaryStream({
          fetchImpl: figmaDispatchFetch(observedFigmaFetch, dispatch),
          url: `${FIGMA_API_BASE}${endpoint}`,
          headers: { 'X-Figma-Token': token },
          signal: signal || undefined,
          firstByteTimeoutMs: FIGMA_STREAM_LIMITS.firstByteTimeoutMs,
          stallTimeoutMs: FIGMA_STREAM_LIMITS.stallTimeoutMs,
          maxDecodedBytes: FIGMA_STREAM_LIMITS.maxDecodedBytes,
          deadlineAt,
          errorBodyBytes: FIGMA_ERROR_BODY_BYTES,
          onChunk: (chunk) => {
            if (onProgress) onProgress(chunk.length);
            return reader.write(chunk);
          },
        });
        if (!response.ok) {
          reader.abort();
          throw figmaHttpFailureError(endpoint, response, errorBody, apiBudget);
        }
        const summary = await reader.end();
        if (scopeEntry?.envelope !== 'nodes') options.onDocumentVersion?.(summary.version);
        return summary;
      } catch (error) {
        reader.abort();
        if (dispatch && dispatch.denial) throw figmaDispatchDenialError(endpoint, dispatch.denial, apiBudget);
        if (error && error._crateFigmaParserSafe) throw error;
        if (error && error._crateFigmaReaderSafe) {
          throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
            reason: error.reason === 'too-large'
              ? 'too-large'
              : (error.reason === 'aborted' || error.reason === 'deadline' ? 'timeout' : 'reader-failed'),
            endpointCategory: figmaEndpointCategory(endpoint)
          });
        }
        if (error && error._crateFigmaNetworkSafe) {
          const parserError = safeFigmaParserError(figmaApiFailureMessage(endpoint), {
            reason: error.reason,
            endpointCategory: figmaEndpointCategory(endpoint),
            sizeFacts: error.sizeFacts
          });
          // A stall or a dropped connection is retried once, only where the
          // retry policy allows it (PR-7 D2); it never counts as "too large".
          if ((error.reason === 'timeout' || error.reason === 'request-failed') && !error.aborted &&
              attempt === 0 && figmaStreamRetryAllowed(endpoint)) {
            lastError = parserError;
            continue;
          }
          throw parserError;
        }
        throw safeFigmaParserError(figmaApiFailureMessage(endpoint), {
          reason: 'request-failed',
          endpointCategory: figmaEndpointCategory(endpoint)
        });
      }
    }
    throw lastError || safeFigmaParserError(figmaApiFailureMessage(endpoint), {
      reason: 'timeout',
      endpointCategory: figmaEndpointCategory(endpoint)
    });
  }

  async extractAssetsFromFileKey(fileKey, scopeEntry = null, apiBudget = null, options = {}) {
    const token = options && typeof options.token === 'string' ? options.token : await this.getStoredToken();
    if (!token || !fetch) {
      return this._figmaExtractionResult({
        assets: [],
        errors: ["No token or fetch available"],
        warnings: [],
        scope: {
          scopeMode: scopeEntry && scopeEntry.scopeMode === 'current-page' ? 'current-page' : 'entire-file',
          lockStatus: 'unresolved',
          lockedPageId: null,
          lockedPageName: null,
          statusReason: scopeEntry && scopeEntry.scopeMode === 'current-page' ? FIGMA_SCOPE_REASONS.FILE_FETCH_FAILED : null,
          warning: null,
          fileFetchStatus: 'not-attempted',
          fileFetchFailureReason: 'not-connected',
          assetFetchStatus: 'not-attempted'
        }
      });
    }

    // PR-7 round 10: an automatic poll's read decides each request when it
    // sends it (main's read gate); a user read has none.
    const readDispatch = createFigmaReadDispatch(options && options.dispatchGate);
    try {
      // Stream the file through the reader; only its summary comes back.
      // Current Page reads only its page (PR-3b-3), with component lookups.
      const signal = options && options.signal ? options.signal : null;
      const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;
      const documentSummary = await this._readScopedDocumentSummary(fileKey, token, scopeEntry, apiBudget, {
        signal,
        onProgress,
        onDocumentVersion: options.onDocumentVersion,
        ...(readDispatch ? { dispatchGate: readDispatch.gate } : {}),
      });
      const result = await this._extractAssetsFromSummary(fileKey, documentSummary, apiBudget, token, signal,
        readDispatch ? readDispatch.gate : null, options.deferRenders, options.onImageRefs);
      // The summary goes back to the caller (main keeps it for reuse); it is
      // never part of a scan result.
      if (result.scope && result.scope.fileFetchStatus === 'success' && !documentSummary.lookupFailure) {
        Object.defineProperty(result, 'documentSummary', { value: documentSummary, enumerable: true, configurable: true, writable: true });
      }
      return markFigmaReadDispatchDeferred(result, readDispatch);
    } catch (e) {
      console.error('[crate][figma] extractAssetsFromFileKey error:', redactFigmaParserText(e.message));
      return markFigmaReadDispatchDeferred(this._figmaFileReadFailureResult(scopeEntry, e), readDispatch);
    }
  }

  // The step after a document read: the image map (or the render fallback)
  // for the refs in a document summary.  Also run alone on a kept summary
  // when a package scan reuses a completed read (D3).
  async _extractAssetsFromSummary(fileKey, documentSummary, apiBudget, token, signal = null, dispatchGate = null, deferRenders = false, onImageRefs = null) {
    const followUpBudget = createFigmaFollowUpBudget(apiBudget);
    const requestOptions = signal ? { signal } : {};
    // PR-7 round 10 (Astra r10 F1, F2; Sol S10-1): an automatic read's image
    // map and render batches are decided when each is sent.
    if (typeof dispatchGate === 'function') requestOptions.dispatchGate = dispatchGate;

    const assets = [];
    const errors = [];
    const warnings = [];
    let assetFetchFailed = false;
    let assetFetchFailureReason = null;
    let retryAfterMs = null;
    const scope = { ...documentSummary.scope };

    if (scope.warning) {
      warnings.push(redactFigmaParserText(scope.warning));
    }
    if (scope.scopeMode === 'current-page' && scope.lockStatus !== 'locked') {
      return this._figmaExtractionResult({
        assets: [],
        errors,
        warnings,
        scope: {
          scopeMode: scope.scopeMode,
          lockStatus: scope.lockStatus,
          lockedPageId: scope.lockedPageId,
          lockedPageName: scope.lockedPageName,
          statusReason: scope.statusReason,
          warning: scope.warning,
          fileFetchStatus: 'success',
          assetFetchStatus: 'not-attempted'
        }
      });
    }

    // A component lookup that failed (other than as absent) leaves the file
    // INCOMPLETE: no image map, no render fallback, never Ready.
    if (documentSummary.lookupFailure) {
      const failure = documentSummary.lookupFailure;
      const lookupRetryAfterMs = Number.isSafeInteger(failure.retryAfterMs) && failure.retryAfterMs > 0 ? failure.retryAfterMs : null;
      errors.push('Component lookups did not finish for a tracked Figma file.');
      return this._figmaExtractionResult({
        assets: [],
        errors,
        warnings,
        scope: {
          scopeMode: scope.scopeMode,
          lockStatus: scope.lockStatus,
          lockedPageId: scope.lockedPageId,
          lockedPageName: scope.lockedPageName,
          statusReason: scope.statusReason,
          warning: scope.warning,
          fileFetchStatus: 'success',
          assetFetchStatus: 'failed',
          assetFetchFailureReason: typeof failure.reason === 'string' ? failure.reason : 'incomplete',
          retryAfterMs: Math.max(lookupRetryAfterMs || 0, getFigmaScanRetryAfterMs(followUpBudget) || 0) || null
        }
      });
    }

    // Primary path: recover original placed image-fill assets via imageRef mapping
    const imageRefs = new Set(Array.isArray(documentSummary.imageRefs) ? documentSummary.imageRefs : []);
    const refNames = documentSummary.refNames && typeof documentSummary.refNames === 'object'
      ? documentSummary.refNames
      : {};
    const imageRefList = Array.from(imageRefs);
    console.log(
      `[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: imageRefs found (${imageRefList.length})`
    );

    if (imageRefs.size > 0) {
      // Only scoped references are known here. Links, inclusion and bytes
      // are still pending. A progress observer cannot change the read.
      if (!signal?.aborted && typeof onImageRefs === 'function') {
        try { onImageRefs(imageRefs.size, documentSummary.version); } catch (_) {}
      }
      try {
        const imageMapData = await this._fetchAPI(`/files/${fileKey}/images`, token, followUpBudget, requestOptions);
        const imageMap = (imageMapData && imageMapData.meta && imageMapData.meta.images)
          || imageMapData.images
          || {};

        const resolvedImageRefs = [];
        let missingRequired = false;
        for (const imageRef of imageRefs) {
          const url = imageMap[imageRef];
          const label = refNames[imageRef];
          if (typeof url !== 'string' || !url) {
            if (!label?.gifOnly) missingRequired = true;
            continue;
          }
          let inferredFormat = null;
          try {
            const pathname = new URL(url).pathname || '';
            const match = pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
            if (match) inferredFormat = match[1];
          } catch (e) {
            const bareUrl = String(url).split('?')[0].toLowerCase();
            const match = bareUrl.match(/\.([a-z0-9]{2,5})$/);
            if (match) inferredFormat = match[1];
          }
          resolvedImageRefs.push(imageRef);
          const name = label?.gifOnly ? label.name : label;
          const rawLayerName = typeof name === 'string' && name.trim()
            ? name.trim()
            : imageRef;
          assets.push({
            url,
            nodeId: imageRef,
            name: this.buildFigmaAssetName(rawLayerName, `${fileKey}\0${imageRef}`),
            figmaLayerName: rawLayerName,
            imageRef,
            figmaFileKey: fileKey,
            figmaAssetKey: imageRef,
            format: inferredFormat,
            fileKey,
            figmaPageId: scope.lockedPageId,
            figmaPageName: scope.lockedPageName,
            source: 'figma-auto'
          });
        }
        console.log(
          `[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: image URLs resolved (${resolvedImageRefs.length})`
        );
        if (missingRequired) {
          assetFetchFailed = true;
          assetFetchFailureReason = assetFetchFailureReason || 'incomplete';
          errors.push('Image-fill recovery did not return every tracked Figma asset.');
        }
      } catch (err) {
        assetFetchFailed = true;
        assetFetchFailureReason = assetFetchFailureReason || classifyFigmaParserFailure(err);
        retryAfterMs = Math.max(retryAfterMs || 0, getFigmaParserRetryAfterMs(err) || 0) || null;
        errors.push(`Image-fill recovery failed for a tracked Figma file: ${redactFigmaParserText(err.message)}`);
        if (retryAfterMs || isFigmaScanRateLimited(followUpBudget)) {
          return this._figmaExtractionResult({
            assets: [],
            errors,
            warnings,
            scope: {
              scopeMode: scope.scopeMode,
              lockStatus: scope.lockStatus,
              lockedPageId: scope.lockedPageId,
              lockedPageName: scope.lockedPageName,
              statusReason: scope.statusReason,
              warning: scope.warning,
              fileFetchStatus: 'success',
              assetFetchStatus: 'failed',
              assetFetchFailureReason,
              retryAfterMs: Math.max(retryAfterMs || 0, getFigmaScanRetryAfterMs(followUpBudget) || 0) || null
            }
          });
        }
        // A failed image map leaves the file INCOMPLETE.  The render
        // fallback is not a substitute for the placed images.
        return this._figmaExtractionResult({
          assets: [],
          errors,
          warnings,
          scope: {
            scopeMode: scope.scopeMode,
            lockStatus: scope.lockStatus,
            lockedPageId: scope.lockedPageId,
            lockedPageName: scope.lockedPageName,
            statusReason: scope.statusReason,
            warning: scope.warning,
            fileFetchStatus: 'success',
            assetFetchStatus: 'failed',
            assetFetchFailureReason,
            retryAfterMs
          }
        });
      }
    }

    // A placed image and a deliberate export are separate assets. A plain
    // placement must not also become a rendering. Preserve the legacy
    // fallback for documents without usable refs in standalone extraction.
    const imageNodeIds = (assets.length || (deferRenders && imageRefs.size))
      ? documentSummary.exportNodeIds : documentSummary.imageNodeIds;
    const nodeNames = documentSummary.nodeNames || {};
    const renderVersion = normalizeFigmaChangeToken({ source: 'meta', version: documentSummary.version })?.version;
    const addRender = (nodeId, url) => {
      const rawLayerName = typeof nodeNames[nodeId] === 'string' && nodeNames[nodeId].trim()
        ? nodeNames[nodeId].trim()
        : nodeId;
      assets.push({
        url,
        nodeId,
        renderVersion,
        name: this.buildFigmaAssetName(rawLayerName, `${fileKey}\0${nodeId}`),
        figmaLayerName: rawLayerName,
        format: 'png',
        fileKey,
        figmaFileKey: fileKey,
        figmaAssetKey: nodeId,
        figmaPageId: scope.lockedPageId,
        figmaPageName: scope.lockedPageName,
        source: 'figma-auto'
      });
    };
    if (!assets.length && !imageNodeIds.length && scope.scopeMode === 'current-page' && !assetFetchFailed) {
      scope.statusReason = FIGMA_SCOPE_REASONS.ZERO_IMAGE_REFS;
      scope.warning = scope.warning || currentPageScopeWarning(scope.statusReason);
      warnings.push(redactFigmaParserText(scope.warning));
    }

    // Main can commit node identities without a signed URL. Package obtains
    // pinned URLs only after scope, exclusions and cache verification.
    if (deferRenders) {
      for (const id of imageNodeIds) addRender(id, null);
    }
    const batches = deferRenders ? [] : this._imageBatches(imageNodeIds);
    for (const batch of batches) {
      try {
        const imagesData = await this._fetchAPI(
          this._imageEndpoint(fileKey, batch, renderVersion),
          token,
          followUpBudget,
          requestOptions
        );

        const resolvedBatchNodeIds = new Set();
        // PR #385 (D-6): only an id this batch requested is admitted or
        // stamped with the requested page; any other id fails the batch.
        const requestedBatchNodeIds = new Set(batch);
        let unexpectedBatchNodeId = false;
        if (imagesData.images) {
          for (const [nodeId, url] of Object.entries(imagesData.images)) {
            if (!requestedBatchNodeIds.has(nodeId)) {
              unexpectedBatchNodeId = true;
              continue;
            }
            if (url) {
              resolvedBatchNodeIds.add(nodeId);
              addRender(nodeId, url);
            }
          }
        }
        if (resolvedBatchNodeIds.size < requestedBatchNodeIds.size) {
          assetFetchFailed = true;
          assetFetchFailureReason = assetFetchFailureReason || 'incomplete';
          errors.push('Rendered asset recovery did not return every tracked Figma asset.');
        } else if (unexpectedBatchNodeId) {
          assetFetchFailed = true;
          assetFetchFailureReason = assetFetchFailureReason || 'render-set-mismatch';
        }
      } catch (err) {
        assetFetchFailed = true;
        assetFetchFailureReason = assetFetchFailureReason || classifyFigmaParserFailure(err);
        retryAfterMs = Math.max(retryAfterMs || 0, getFigmaParserRetryAfterMs(err) || 0) || null;
        errors.push(`Batch image export failed for a tracked Figma file: ${redactFigmaParserText(err.message)}`);
        if (retryAfterMs || isFigmaScanRateLimited(followUpBudget)) break;
      }
    }

    const dedupedAssets = this.deduplicateFigmaAssets(assets);
    console.log(
      `[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: combined inventory counts ` +
      `resolved=${assets.length} deduped=${dedupedAssets.length} passed_to_ingestion=${dedupedAssets.length}`
    );
    return this._figmaExtractionResult({
      assets: dedupedAssets,
      errors,
      warnings,
      scope: {
        scopeMode: scope.scopeMode,
        lockStatus: scope.lockStatus,
        lockedPageId: scope.lockedPageId,
        lockedPageName: scope.lockedPageName,
        statusReason: scope.statusReason,
        warning: scope.warning,
        fileFetchStatus: 'success',
        assetFetchStatus: assetFetchFailed ? 'failed' : 'success',
        assetFetchFailureReason: assetFetchFailed ? (assetFetchFailureReason || 'incomplete') : null,
        retryAfterMs
      }
    });
  }

  // The result of a file whose document could not be read: INCOMPLETE, with
  // an honest reason, in both scopes.
  _figmaFileReadFailureResult(scopeEntry, e) {
    const isCurrentPage = scopeEntry && scopeEntry.scopeMode === 'current-page';
    const statusReason = isCurrentPage && scopeEntry && scopeEntry.candidateSource === 'prototype-route'
      ? FIGMA_SCOPE_REASONS.PROTOTYPE_FILE_FETCH_FAILED
      : FIGMA_SCOPE_REASONS.FILE_FETCH_FAILED;
    const fileFetchFailureReason = classifyFigmaParserFailure(e);
    const retryAfterMs = getFigmaParserRetryAfterMs(e);
    const fileFetchSizeFacts = getFigmaParserSizeFacts(e);
    // Rate limits keep their existing cooldown copy.  Otherwise a known
    // size or timing reason gets honest copy in both scopes; Current Page
    // keeps its scope-specific text for every other reason.
    // A prototype link keeps its own copy: it tells the user to paste a
    // design link, which is the fix whatever the transport reason was.
    const reasonWarning = fileFetchFailureReason === 'rate-limited' ||
      statusReason === FIGMA_SCOPE_REASONS.PROTOTYPE_FILE_FETCH_FAILED
      ? null
      : figmaFileFetchFailureWarning(isCurrentPage, fileFetchFailureReason);
    const warning = reasonWarning
      || (isCurrentPage
        ? currentPageScopeWarning(statusReason, fileFetchFailureReason)
        : (fileFetchFailureReason === 'rate-limited'
          ? null
          : 'Crate could not read this Figma file. No Figma assets from this file will be captured in this scan.'));
    return this._figmaExtractionResult({
      assets: [],
      errors: [redactFigmaParserText(e.message)],
      warnings: warning ? [warning] : [],
      scope: {
        scopeMode: isCurrentPage ? 'current-page' : 'entire-file',
        lockStatus: 'unresolved',
        lockedPageId: null,
        lockedPageName: null,
        statusReason: isCurrentPage ? statusReason : null,
        warning,
        fileFetchStatus: 'failed',
        fileFetchFailureReason,
        ...(fileFetchSizeFacts ? { fileFetchSizeFacts } : {}),
        assetFetchStatus: 'not-attempted',
        retryAfterMs,
        // Route B r2 (P-4): the document request was refused locally and
        // never sent; this file was not read.
        ...(getFigmaDispatchDenial(e) ? { documentNotSent: true } : {})
      }
    });
  }

  /**
   * PR-4: fresh signed URLs for assets whose CDN URL expired (403 or 410).
   * Image refs come from the image map (one request per file); render
   * fallback nodes from /images/{key}.  Returns
   * { [fileKey]: { refs: { ref: url }, nodes: { id: url } } }; a request that
   * fails leaves its assets out.  URLs stay in memory.
   */
  async refreshFigmaAssetUrls(assets, token, { signal = null, onError = null } = {}) {
    const byFile = new Map();
    for (const asset of Array.isArray(assets) ? assets : []) {
      if (!asset) continue;
      const fileKey = typeof asset.figmaFileKey === 'string' && asset.figmaFileKey ? asset.figmaFileKey : asset.fileKey;
      if (typeof fileKey !== 'string' || !fileKey) continue;
      const entry = byFile.get(fileKey) || { refs: new Set(), nodes: new Set() };
      if (typeof asset.imageRef === 'string' && asset.imageRef) entry.refs.add(asset.imageRef);
      else if (typeof asset.nodeId === 'string' && asset.nodeId) {
        const version = asset.renderVersion || null;
        if (entry.nodes.size && entry.version !== version) throw new Error('Conflicting Figma render versions');
        entry.version = version;
        entry.nodes.add(asset.nodeId);
      }
      byFile.set(fileKey, entry);
    }
    // #384 fix c1 (MF-1): see _fetchAPI's `refresh`.
    const requestOptions = signal ? { signal, refresh: true } : { refresh: true };
    const result = {};
    for (const [fileKey, wanted] of byFile) {
      const budget = createByteBudget(FIGMA_NETWORK_LIMITS.apiOperationBytes, FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs);
      const fresh = { refs: {}, nodes: {} };
      if (wanted.refs.size > 0) {
        try {
          const data = await this._fetchAPI(`/files/${fileKey}/images`, token, budget, requestOptions);
          const map = (data && data.meta && data.meta.images) || (data && data.images) || {};
          for (const ref of wanted.refs) if (typeof map[ref] === 'string' && map[ref]) fresh.refs[ref] = map[ref];
        } catch (error) {
          // PR-4 fix round 1 (Neon M3): a 429 or a rejected token is the
          // caller's to handle (rate-limit or auth path), never swallowed.
          if (isFigmaRefreshRejection(error)) throw error;
          if (typeof onError === 'function') onError({ fileKey, kind: 'refs', error });
        }
      }
      const nodeBatches = this._imageBatches([...wanted.nodes]);
      for (let batchIndex = 0; batchIndex < nodeBatches.length; batchIndex++) {
        const batch = nodeBatches[batchIndex];
        try {
          const data = await this._fetchAPI(this._imageEndpoint(fileKey, batch, wanted.version), token, budget, requestOptions);
          const images = (data && data.images) || {};
          const requested = new Set(batch);
          if (Object.keys(images).some(id => !requested.has(id))) {
            throw new Error('Figma returned an unexpected render ID');
          }
          for (const id of batch) if (typeof images[id] === 'string' && images[id]) fresh.nodes[id] = images[id];
        } catch (error) {
          if (isFigmaRefreshRejection(error)) throw error;
          if (typeof onError === 'function') {
            const ids = getFigmaDispatchDenial(error) ? batch : nodeBatches.slice(batchIndex).flat();
            onError({ fileKey, kind: 'nodes', ids, error });
          }
          // Route B r2 (C4, D-4): a batch a live wait kept from being sent
          // leaves its assets out; each later batch is asked for again.
          if (getFigmaDispatchDenial(error)) continue;
          break;
        }
      }
      result[fileKey] = fresh;
    }
    return result;
  }

  // D3: the image map and render step on a summary kept from a completed
  // read of the same version.  Any failure leaves the file INCOMPLETE.
  async _extractAssetsFromKeptSummary(fileKey, scopeEntry, summary, token, signal = null, apiBudget = null, dispatchGate = null, deferRenders = false, onImageRefs = null) {
    const readBudget = createByteBudget(
      FIGMA_NETWORK_LIMITS.apiOperationBytes,
      FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
    );
    const readDispatch = createFigmaReadDispatch(dispatchGate);
    let result;
    try {
      result = await this._extractAssetsFromSummary(fileKey, structuredClone(summary), readBudget, token, signal,
        readDispatch ? readDispatch.gate : null, deferRenders, onImageRefs);
      delete result.documentSummary;
    } catch (error) {
      result = this._figmaFileReadFailureResult(scopeEntry, error);
    }
    markFigmaReadDispatchDeferred(result, readDispatch);
    const rateLimit = figmaReadRateLimitFacts(readBudget);
    if (rateLimit) markFigmaScanRateLimited(apiBudget, rateLimit.retryAfterMs, rateLimit.rateLimitType);
    return result;
  }

  // One file's read.  With options.readFile (the main process's Figma read
  // lane) the read may be shared with another scan of the same file: it then
  // runs with a budget of its own, and the rate-limit facts it learned are
  // copied into this scan's budget.  A shared read this scan stopped waiting
  // for (an abort, or a bounded wait that ran out) is a failed read: the
  // file stays INCOMPLETE.
  async _readTrackedFileForScan(fileKey, scopeEntry, apiBudget, token, options = {}, changeToken = null) {
    // PR-7 round 10: an automatic poll's read is decided request by request
    // when each is sent (main's read gate).
    const dispatchGate = typeof options.readDispatchGate === 'function' ? options.readDispatchGate : null;
    const deferRenders = options.deferLinkedRenders && !!scopeEntry?.primaryKey;
    if (typeof options.readFile !== 'function') {
      return this.extractAssetsFromFileKey(fileKey, scopeEntry, apiBudget, { token, signal: options.signal || null, dispatchGate, deferRenders });
    }
    const endpoint = `/files/${fileKey}`;
    const run = async (signal, onProgress = null, onDocumentVersion = null, onImageRefs = null) => {
      const readBudget = createByteBudget(
        FIGMA_NETWORK_LIMITS.apiOperationBytes,
        FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
      );
      const extractResult = await this.extractAssetsFromFileKey(fileKey, scopeEntry, readBudget, {
        token, signal, onProgress, onDocumentVersion, onImageRefs, dispatchGate, deferRenders,
      });
      return { extractResult, rateLimit: figmaReadRateLimitFacts(readBudget) };
    };
    let outcome;
    try {
      outcome = await options.readFile({
        fileKey,
        primaryKey: scopeEntry && typeof scopeEntry.primaryKey === 'string' ? scopeEntry.primaryKey : null,
        scopeEntry,
        // The version this scan saw: a read of another version is never joined.
        changeToken,
        run,
      });
    } catch (error) {
      const safeError = error && error._crateFigmaParserSafe
        ? error
        : safeFigmaParserError(figmaApiFailureMessage(endpoint), {
          reason: 'timeout',
          endpointCategory: figmaEndpointCategory(endpoint)
        });
      return this._figmaFileReadFailureResult(scopeEntry, safeError);
    }
    if (!outcome || !outcome.extractResult || typeof outcome.extractResult !== 'object') {
      return this._figmaFileReadFailureResult(scopeEntry, safeFigmaParserError(figmaApiFailureMessage(endpoint), {
        reason: 'reader-failed',
        endpointCategory: figmaEndpointCategory(endpoint)
      }));
    }
    if (outcome.rateLimit) {
      markFigmaScanRateLimited(apiBudget, outcome.rateLimit.retryAfterMs, outcome.rateLimit.rateLimitType);
    }
    // Each scan gets its own copy: the caller annotates the assets.
    return structuredClone(outcome.extractResult);
  }

  /**
   * Full auto-tracking scan: discover recent files and extract assets.
   * This is the main entry point for the auto-tracking feature.
   *
   * @param {Object} options
   * @param {number} [options.sinceMs] - Only scan files modified after this timestamp
   * @param {number} [options.maxAgeDays=7] - Fallback: look back this many days
   * @param {number} [options.maxFiles=20] - Maximum number of files to process
   * @param {string[]} [options.teamIds=[]] - Team IDs for discovery (Professional+ plan)
   * @param {string[]} [options.fileKeys=[]] - Direct file keys to track (ALL plans)
   * @returns {Promise<{files: Array, assets: Array, errors: Array}>}
   */
  async autoTrackScan(options = {}) {
    const result = { files: [], assets: [], errors: [], warnings: [], scopeEntries: [], candidateDiagnostics: null };
    const apiBudget = createByteBudget(
      FIGMA_NETWORK_LIMITS.apiOperationBytes,
      FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
    );

    // Read the token once per scan.  /me is not called: a rejected token is
    // seen on the first /meta request instead (one fewer request per scan).
    const token = typeof options.token === 'string' && options.token ? options.token : await this.getStoredToken();
    const tokenStatus = token && fetch
      ? { valid: true }
      : { valid: false, reason: 'invalid-token' };
    if (!tokenStatus.valid) {
      const failureReason = tokenStatus.reason || 'invalid-token';
      if (failureReason === 'rate-limited' || isFigmaScanRateLimited(apiBudget)) {
        result.rateLimited = true;
      }
      result.errors.push({
        type: failureReason === 'invalid-token' ? 'auth' : 'request',
        message: failureReason === 'rate-limited'
          ? 'Figma is temporarily rate limiting this scan.'
          : 'Figma token invalid or not set'
      });
      result.retryAfterMs = tokenStatus.retryAfterMs || null;
      result.candidateDiagnostics = summarizeFigmaCandidateDiagnostics({
        fileKeys: options.fileKeys || [],
        scopeEntries: options.scopeEntries || [],
        metadataDiagnostics: [{
          metadataStatus: 'failed',
          metadataFailureReason: failureReason,
          retryAfterMs: tokenStatus.retryAfterMs || null
        }]
      });
      return result;
    }

    // Route B r2 (C1): a background pass is a version check only: one /meta
    // per tracked file, no depth=1 fallback, no team listing (D-11) and no
    // /me after a refused /meta.  Main also decides no read for it.
    const backgroundVersionOnly = options.backgroundVersionOnly === true;
    const teamIds = backgroundVersionOnly ? [] : (options.teamIds || []);
    const fileKeys = options.fileKeys || [];
    const scopeEntries = Array.isArray(options.scopeEntries) ? options.scopeEntries : [];
    const scopeEntriesByKey = new Map(
      scopeEntries
        .filter(entry => entry && typeof entry.key === 'string' && entry.key.trim())
        .map(entry => [entry.key.trim(), entry])
    );

    if (teamIds.length === 0 && fileKeys.length === 0) {
      result.errors.push({ type: 'config', message: 'No Figma team IDs or file URLs configured — add files in Settings → Figma' });
      return result;
    }

    // Discover recent files
    const discovery = await this.discoverRecentFiles({
      sinceMs: options.sinceMs,
      maxAgeDays: options.maxAgeDays || 7,
      teamIds,
      fileKeys,
      apiBudget,
      token,
      signal: options.signal || null,
      noMeta: options.noMeta === true,
      noDepthFallback: options.noDepthFallback === true || backgroundVersionOnly,
      noDepthFallbackKeys: Array.isArray(options.noDepthFallbackKeys) ? options.noDepthFallbackKeys : [],
      // PR-7 round 9: version discovery only; document reads are decided by
      // main's read decision (decideFileRead) as before.
      dispatchGate: typeof options.dispatchGate === 'function' ? options.dispatchGate : null
    });

    // Handle both old array format and new {recentFiles, errors} format
    const files = Array.isArray(discovery) ? discovery : (discovery.recentFiles || []);
    const metadataDiagnostics = Array.isArray(discovery && discovery.candidateDiagnostics)
      ? discovery.candidateDiagnostics
      : [];
    const extractionDiagnostics = [];
    if (discovery.errors && discovery.errors.length > 0) {
      result.errors.push(...redactFigmaParserIssues(discovery.errors));
    }
    result.metaUnavailable = files.some(file => file && file.metaUnavailable === true);
    // One "Metadata fetch failed" error per refused version check; main does
    // not count those as poll activity (PR-7 fix round 6).
    result.refusedVersionChecks = files.filter(file => file && file.isTracked && file.metadataRefused === true).length;
    result.rateLimitType = getFigmaScanRateLimitType(apiBudget);

    // When every tracked file refused both version requests (403/404), ask
    // /me once whether the token itself was rejected, as scans did before.
    const trackedMetadataFailures = metadataDiagnostics.filter(diagnostic => diagnostic && diagnostic.metadataStatus === 'failed');
    // Route B r2 (§4 rule 1): never for a background pass, whose refused
    // /meta is only that file's note; a user pass still asks.
    if (
      !backgroundVersionOnly &&
      fileKeys.length > 0 &&
      trackedMetadataFailures.length === metadataDiagnostics.length &&
      trackedMetadataFailures.length > 0 &&
      trackedMetadataFailures.every(diagnostic => diagnostic.metadataFailureReason === 'access-denied')
    ) {
      const tokenCheck = await this.verifyToken(apiBudget, {
        signal: options.signal || null,
        dispatchGate: typeof options.dispatchGate === 'function' ? options.dispatchGate : null,
      });
      if (!tokenCheck.valid && !isFigmaScanRateLimited(apiBudget) && tokenCheck.reason !== 'request-failed' &&
          tokenCheck.reason !== 'timeout' && tokenCheck.reason !== 'server-error') {
        metadataDiagnostics.push({ metadataStatus: 'failed', metadataFailureReason: 'invalid-token' });
      }
    }

    // A token Figma rejects on /meta stops the scan with the same auth error
    // the old /me check produced, so polling stops instead of retrying.
    if (metadataDiagnostics.some(diagnostic => diagnostic && diagnostic.metadataFailureReason === 'invalid-token')) {
      result.files = [];
      result.errors = [{ type: 'auth', message: 'Figma token invalid or not set' }];
      result.candidateDiagnostics = summarizeFigmaCandidateDiagnostics({
        fileKeys,
        scopeEntries,
        metadataDiagnostics
      });
      return result;
    }

    const trackedFiles = files.filter(file => file.isTracked);
    const nonTrackedFiles = files.filter(file => !file.isTracked);
    const cappedNonTrackedFiles = nonTrackedFiles.slice(0, options.maxFiles || 20);
    result.files = [...trackedFiles, ...cappedNonTrackedFiles];
    console.log(
      `[crate][figma] autoTrackScan final file count=${result.files.length}`
    );

    const discoveryRetryAfterMs = Math.max(
      discovery && Number.isSafeInteger(discovery.retryAfterMs) ? discovery.retryAfterMs : 0,
      getFigmaScanRetryAfterMs(apiBudget) || 0
    ) || null;
    if (discoveryRetryAfterMs || isFigmaScanRateLimited(apiBudget)) {
      result.rateLimited = true;
      result.retryAfterMs = discoveryRetryAfterMs;
      result.assets = [];
      result.candidateDiagnostics = summarizeFigmaCandidateDiagnostics({
        fileKeys,
        scopeEntries,
        metadataDiagnostics,
        extractionDiagnostics
      });
      result.candidateDiagnostics.retryAfterMs = Math.max(
        result.candidateDiagnostics.retryAfterMs || 0,
        discoveryRetryAfterMs || 0
      ) || null;
      result.errors = redactFigmaParserIssues(result.errors);
      result.warnings = redactFigmaParserIssues(result.warnings);
      return result;
    }

    const allChangeTokens = {};
    for (const file of result.files) {
      const changeToken = normalizeFigmaChangeToken(file && file.changeToken);
      if (file && typeof file.key === 'string' && changeToken) allChangeTokens[file.key] = changeToken;
    }

    // Candidate keys of one tracked file are tried in order; once one is
    // read (and, for Current Page, its page locks), the others are not.
    const resolvedPrimaryKeys = new Set();

    // Extract assets from each file
    for (const file of result.files) {
      try {
        const scopeEntry = scopeEntriesByKey.get(file.key) || null;
        const candidatePrimaryKey = scopeEntry && typeof scopeEntry.primaryKey === 'string' ? scopeEntry.primaryKey : null;
        if (candidatePrimaryKey && resolvedPrimaryKeys.has(candidatePrimaryKey)) continue;
        // Main owns the stored scan state.  It may answer with a stored scope
        // entry for a file that has not changed (or must wait), and then this
        // scan reads nothing more for that file.
        const readRequest = {
          fileKey: file.key,
          primaryKey: scopeEntry && typeof scopeEntry.primaryKey === 'string' ? scopeEntry.primaryKey : null,
          scopeEntry,
          changeToken: normalizeFigmaChangeToken(file.changeToken),
          // A successful check with neither a version nor a timestamp is
          // different from a request that was never sent or never answered.
          ...(file.changeToken === null ? { emptyCheck: true } : {}),
          allChangeTokens,
          metaUnavailable: file.metaUnavailable === true,
          metadataFailed: file.metadataFailed === true,
          metadataRefused: file.metadataRefused === true
        };
        const decision = typeof options.decideFileRead === 'function'
          ? options.decideFileRead(readRequest)
          : null;
        if (decision && decision.omit === true) continue;
        // A stored result main answered with (a file that has not changed,
        // or must wait).
        const reportStoredDecision = (decision) => {
          const stored = decision.scopeEntry;
          // A stored result is reported, but its failure reasons are not
          // counted as fresh answers from Figma (a stored 429 must never
          // start a new cooldown).
          extractionDiagnostics.push({
            fileFetchStatus: stored.fileFetchStatus || 'unknown',
            fileFetchFailureReason: null,
            lockStatus: stored.lockStatus || 'unknown',
            statusReason: stored.statusReason || null,
            candidateSource: scopeEntry && scopeEntry.candidateSource,
            assetFetchStatus: stored.assetFetchStatus || 'unknown',
            assetFetchFailureReason: null,
            assetCount: 0,
            readDecision: typeof decision.reason === 'string' ? decision.reason : 'skipped',
            changeSource: file.changeToken && file.changeToken.source ? file.changeToken.source : 'none',
            retryAfterMs: null
          });
          result.scopeEntries.push({
            ...stored,
            fileKey: file.key,
            primaryKey: scopeEntry && typeof scopeEntry.primaryKey === 'string' ? scopeEntry.primaryKey : null,
            fileName: file.name,
            candidateSource: scopeEntry && scopeEntry.candidateSource,
            changeToken: normalizeFigmaChangeToken(file.changeToken),
            readDecision: typeof decision.reason === 'string' ? decision.reason : 'skipped'
          });
          // PR-4 fix round 1 (Fable F2, Neon M2): a stored answer that
          // resolves the tracked file (a complete reuse) ends its candidate
          // keys exactly as a read does: a fallback key is never read.
          if (
            candidatePrimaryKey &&
            stored.fileFetchStatus === 'success' &&
            (stored.scopeMode !== 'current-page' || stored.lockStatus === 'locked')
          ) {
            resolvedPrimaryKeys.add(candidatePrimaryKey);
          }
        };
        if (decision && decision.scopeEntry && typeof decision.scopeEntry === 'object') {
          reportStoredDecision(decision);
          continue;
        }
        const readStartedAt = Date.now();
        // D3 (PR-3b-3): a completed read of this exact version, kept by main,
        // is reused: only the image map and render step runs again.
        const reuseSummary = decision && decision.reuseSummary && typeof decision.reuseSummary === 'object'
          ? decision.reuseSummary
          : null;
        const extractResult = reuseSummary
          ? await this._extractAssetsFromKeptSummary(file.key, scopeEntry, reuseSummary, token, options.signal || null, apiBudget,
            typeof options.readDispatchGate === 'function' ? options.readDispatchGate : null, options.deferLinkedRenders && !!candidatePrimaryKey,
            (count, version) => options.onKeptImageRefs?.(readRequest, count, version))
          : await this._readTrackedFileForScan(file.key, scopeEntry, apiBudget, token, options, normalizeFigmaChangeToken(file.changeToken));
        // PR-7 round 10: a background read whose next request the budget
        // could not afford when it was to be sent (and that met no wait)
        // waits for the budget, as main decides; what it read so far is not
        // used.
        const deferredRead = extractResult && extractResult.scope && extractResult.scope.dispatchDeferred === true &&
          !(extractResult.scope.retryAfterMs || isFigmaScanRateLimited(apiBudget)) &&
          typeof options.deferFileRead === 'function'
          ? options.deferFileRead(readRequest)
          : null;
        if (extractResult && extractResult.scope) delete extractResult.scope.dispatchDeferred;
        if (deferredRead) {
          // The tracked file waits as a whole: no other candidate of it is
          // read in this scan.
          if (candidatePrimaryKey) resolvedPrimaryKeys.add(candidatePrimaryKey);
          if (deferredRead.omit === true) continue;
          if (deferredRead.scopeEntry && typeof deferredRead.scopeEntry === 'object') {
            reportStoredDecision(deferredRead);
            continue;
          }
        }
        const readDurationMs = Math.max(0, Date.now() - readStartedAt);
        if (extractResult.errors && extractResult.errors.length > 0) { result.errors.push(...redactFigmaParserIssues(extractResult.errors)); }
        if (extractResult.warnings && extractResult.warnings.length > 0) { result.warnings.push(...redactFigmaParserIssues(extractResult.warnings)); }
        if (extractResult.scope) {
          extractionDiagnostics.push({
            fileFetchStatus: extractResult.scope.fileFetchStatus || 'unknown',
            fileFetchFailureReason: extractResult.scope.fileFetchFailureReason || null,
            lockStatus: extractResult.scope.lockStatus || 'unknown',
            statusReason: extractResult.scope.statusReason || null,
            candidateSource: scopeEntry && scopeEntry.candidateSource,
            assetFetchStatus: extractResult.scope.assetFetchStatus || 'unknown',
            assetFetchFailureReason: extractResult.scope.assetFetchFailureReason || null,
            fileFetchSizeFacts: normalizeFigmaSizeFacts(extractResult.scope.fileFetchSizeFacts),
            assetCount: Array.isArray(extractResult.assets) ? extractResult.assets.length : 0,
            readDecision: reuseSummary ? 'reused' : (extractResult.scope.documentNotSent === true ? 'not-sent' : 'read'),
            changeSource: file.changeToken && file.changeToken.source ? file.changeToken.source : 'none',
            retryAfterMs: extractResult.scope.retryAfterMs || null
          });
          result.scopeEntries.push({
            fileKey: file.key,
            primaryKey: scopeEntry && typeof scopeEntry.primaryKey === 'string'
              ? scopeEntry.primaryKey
              : null,
            fileName: file.name,
            candidateSource: scopeEntry && scopeEntry.candidateSource,
            scopeMode: extractResult.scope.scopeMode,
            lockStatus: extractResult.scope.lockStatus,
            lockedPageId: extractResult.scope.lockedPageId,
            lockedPageName: extractResult.scope.lockedPageName,
            statusReason: extractResult.scope.statusReason || null,
            warning: extractResult.scope.warning ? redactFigmaParserText(extractResult.scope.warning) : null,
            fileFetchStatus: extractResult.scope.fileFetchStatus || null,
            fileFetchFailureReason: extractResult.scope.fileFetchFailureReason || null,
            assetFetchStatus: extractResult.scope.assetFetchStatus || null,
            assetFetchFailureReason: extractResult.scope.assetFetchFailureReason || null,
            retryAfterMs: extractResult.scope.retryAfterMs || null,
            changeToken: normalizeFigmaChangeToken(file.changeToken),
            // Route B r2 (P-4): 'read' only when a document request was sent.
            readDecision: reuseSummary ? 'reused' : (extractResult.scope.documentNotSent === true ? 'not-sent' : 'read'),
            readDurationMs
          });
          if (
            candidatePrimaryKey &&
            extractResult.scope.fileFetchStatus === 'success' &&
            (extractResult.scope.scopeMode !== 'current-page' || extractResult.scope.lockStatus === 'locked')
          ) {
            resolvedPrimaryKeys.add(candidatePrimaryKey);
          }
        }
        const extractionRetryAfterMs = Math.max(
          extractResult.scope && Number.isSafeInteger(extractResult.scope.retryAfterMs)
            ? extractResult.scope.retryAfterMs
            : 0,
          getFigmaScanRetryAfterMs(apiBudget) || 0
        ) || null;
        if (extractionRetryAfterMs || isFigmaScanRateLimited(apiBudget)) {
          result.rateLimited = true;
          result.retryAfterMs = Math.max(result.retryAfterMs || 0, extractionRetryAfterMs || 0) || null;
          result.assets = [];
          break;
        }
        for (const asset of extractResult.assets) {
          asset.figmaFileName = file.name;
          asset.figmaFileKey = file.key;
          result.assets.push(asset);
        }
      } catch (e) {
        result.errors.push(`Error extracting from ${redactFigmaParserText(file.name)}: ${redactFigmaParserText(e.message)}`);
      }
    }

    result.candidateDiagnostics = summarizeFigmaCandidateDiagnostics({
      fileKeys,
      scopeEntries,
      metadataDiagnostics,
      extractionDiagnostics
    });
    result.rateLimitType = getFigmaScanRateLimitType(apiBudget) || result.rateLimitType || null;
    result.retryAfterMs = Math.max(
      result.retryAfterMs || 0,
      result.candidateDiagnostics.retryAfterMs || 0,
      getFigmaScanRetryAfterMs(apiBudget) || 0
    ) || null;
    if (result.retryAfterMs || isFigmaScanRateLimited(apiBudget)) {
      result.rateLimited = true;
      result.assets = [];
    }
    result.errors = redactFigmaParserIssues(result.errors);
    result.warnings = redactFigmaParserIssues(result.warnings);
    return result;
  }
}

module.exports = { FigmaParser, parseFigmaRetryAfterMs, configureFigmaStreamReaderLauncher, createWarmFigmaReaderLauncher, FIGMA_LINK_CHECK_LIMITS, classifyFigmaApiRequest };
