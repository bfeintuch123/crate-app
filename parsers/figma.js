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
    onMessage(handler) { child.on('message', handler); },
    onExit(handler) {
      child.on('exit', code => handler(code));
      child.on('error', () => handler(-1));
    },
    kill() { try { child.kill(); } catch (_) {} },
  };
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
    envelope: FIGMA_READER_ENVELOPES.has(scopeEntry.envelope) ? scopeEntry.envelope : null,
    lookupIds: scopeEntry.envelope === 'nodes' && Array.isArray(scopeEntry.lookupIds)
      ? scopeEntry.lookupIds.filter(id => typeof id === 'string').slice(0, FIGMA_LOOKUP_BATCH_IDS)
      : null,
    // PR-6: the ids of one split part, and a node whose place is confirmed.
    ids: Array.isArray(scopeEntry.ids)
      ? scopeEntry.ids.filter(id => typeof id === 'string').slice(0, FIGMA_LOOKUP_BATCH_IDS)
      : null,
    confirmNodeId: typeof scopeEntry.confirmNodeId === 'string' ? scopeEntry.confirmNodeId : null,
  };
}

const FIGMA_READER_ENVELOPES = new Set(['nodes', 'page-list', 'page-set', 'container', 'subtrees']);

// PR-3b-3 component lookups (plan §5.3).
const FIGMA_LOOKUP_BATCH_IDS = 200;
const FIGMA_LOOKUP_BATCH_CHARS = 4000;
const FIGMA_LOOKUP_MAX_ROUNDS = 8;
const FIGMA_LOOKUP_FULL_READ_THRESHOLD = 100;

// Batches of ids for an `ids=` request: at most 200 ids, and at most 4,000
// characters for the whole URL (PR-6: the base, path and other parameters
// count too, `fixedLength`).
function figmaLookupBatches(ids, fixedLength = 0) {
  const batches = [];
  let batch = [];
  let length = Math.max(0, fixedLength);
  for (const id of ids) {
    const encodedLength = encodeURIComponent(id).length + 1;
    if (batch.length > 0 && (batch.length >= FIGMA_LOOKUP_BATCH_IDS || length + encodedLength > FIGMA_LOOKUP_BATCH_CHARS)) {
      batches.push(batch);
      batch = [];
      length = Math.max(0, fixedLength);
    }
    batch.push(id);
    length += encodedLength;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

// The length of a URL around its ids (the base and the path).
function figmaIdsUrlFixedLength(endpointBeforeIds, endpointAfterIds = '') {
  return `${FIGMA_API_BASE}${endpointBeforeIds}`.length + endpointAfterIds.length;
}

// ---------- PR-6: split what Figma refuses ----------
// A file (or page) Figma will not send whole is read in parts: pages, then
// frames, halving refused batches and recursing into a refused frame.  The
// parts are summarized by the reader and merged in document order.  The
// work left is a cursor (ids only on disk) that resumes on the next read.
const FIGMA_SPLIT_MAX_DEPTH = 4;
const FIGMA_SPLIT_MAX_RESTARTS = 2;
const FIGMA_SPLIT_HINT_REPROBE_MS = 24 * 60 * 60 * 1000;
// Tier 1 requests per pass (Bryant, 2026-12-02, pr6/CAPS-DECISION.md).  A
// cap bounds every Tier 1 request of the read, its overhead included.
const FIGMA_SPLIT_CAPS = Object.freeze({
  // A file of unknown plan or seat: one pass after the user's go-ahead.
  unknownConsent: 12,
  // A verified Dev/Full seat: automatic passes, the tokens they leave in
  // PR-7's per-minute bucket for user reads, and user-started passes.
  openAutomatic: Object.freeze({ pro: 6, org: 10, enterprise: 12 }),
  openReserve: Object.freeze({ pro: 2, org: 3, enterprise: 4 }),
  openUser: Object.freeze({ pro: 20, org: 30, enterprise: 40 }),
});
const FIGMA_SPLIT_USER_TRIGGERS = new Set(['manual', 'link-change', 'pre-package']);
const FIGMA_SPLIT_MODES = new Set(['open', 'capped', 'capped-seat', 'unknown']);
const FIGMA_SPLIT_OPEN_PLANS = new Set(['pro', 'org', 'enterprise']);
// A file not known to be open tries one whole read again only on a user's
// read, at most once in 30 days.
const FIGMA_SPLIT_CAUTIOUS_REPROBE_MS = 30 * 24 * 60 * 60 * 1000;
// The longest single wait for a Tier 1 token inside a user's pass.
const FIGMA_SPLIT_MAX_PACE_WAIT_MS = 60 * 1000;
// What a file read in parts (or not) says.  Counts only: nothing private.
const FIGMA_SPLIT_COPY = Object.freeze({
  'split-offer': 'Figma would not send this file in one piece. Reading it in parts uses up to 12 Figma file reads ' +
    "(Crate's estimate), taken from the monthly reads shared by all your Figma files. " +
    'To read it in parts, use Scan Now in Settings again.',
  'split-paused': 'Crate read part of this large Figma file and stopped to protect your shared monthly Figma reads. ' +
    'Use Scan Now in Settings to continue (up to 12 more file reads). If the file changes first, Crate has to start again.',
  'split-changed': 'This Figma file changed while Crate was reading it in parts, so Crate has to start again. ' +
    'Use Scan Now in Settings when edits pause.',
  'split-capped': 'Figma would not send this file in one piece. Files on a Starter plan allow only about 6 to 20 full ' +
    'Figma reads a month, shared across all your files, so Crate does not read this file in parts.',
  'split-capped-seat': 'Figma would not send this file in one piece. A View or Collab seat allows only about 6 to 20 full ' +
    'Figma reads a month, shared across all your files, so Crate does not read this file in parts. A Full or Dev seat can.',
  // A verified Dev/Full seat only: these passes do continue by themselves.
  'split-incomplete': 'Crate is reading this large Figma file in parts and continues on the next scan.',
  'split-restart': 'This Figma file changed while Crate was reading it in parts. Crate will read it again shortly.',
});
const FIGMA_SPLIT_MAX_CURSOR_ITEMS = 1_500_000;
const FIGMA_SPLIT_ID_PATTERN = /^[A-Za-z0-9:;_.-]{1,256}$/;
// Answers that mean "too big to send whole".  A 404, 403, 401, 429 or 5xx is
// not a size answer and never splits.
const FIGMA_SPLIT_TRIGGER_REASONS = new Set(['too-large', 'response-too-large', 'figma-busy', 'status-400', 'timeout']);
const FIGMA_SPLIT_ITEM_TYPES = new Set(['list-pages', 'pages', 'list', 'nodes', 'lookups']);

function isFigmaSplitTrigger(error, signal = null) {
  if (signal && signal.aborted) return false;
  return !!(error && error._crateFigmaParserSafe && FIGMA_SPLIT_TRIGGER_REASONS.has(error._crateFigmaApiFailureReason));
}

// A stall (no answer in time, after the one retry) or Figma's "busy" 400 is
// not a refusal (plan v4.7: only a byte fuse or a repeated HTTP refusal sets
// the split hint).  Only an open file splits on one.
// Fix round 4 (Astra r3 finding 2): a file whose split state holds it as
// capped (a fresh hint, or any automatic trigger) reads nothing, so its
// version check spends no Tier 1 either: no `?depth=1` fallback.
function isFigmaSplitCappedHold(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || input.hint !== 'split') return false;
  const policy = normalizeFigmaSplitPolicy(input.policy);
  if (policy.mode !== 'capped' && policy.mode !== 'capped-seat') return false;
  const age = Number.isSafeInteger(input.hintSetAt) ? now - input.hintSetAt : 0;
  return policy.automatic || age < FIGMA_SPLIT_CAUTIOUS_REPROBE_MS;
}

// Structural round (Astra r4 H3): a read's "may a Tier 1 request go now?"
// outside a pass: only an active wait (a stop) applies, as in checkStop.
function figmaSplitStopCheck(input) {
  const gate = input && typeof input.gate === 'function' ? input.gate : null;
  if (!gate) return null;
  const policy = normalizeFigmaSplitPolicy(input.policy);
  return () => gate({ inPass: false, automatic: policy.automatic, reserve: 0, plan: policy.plan });
}

function isFigmaSplitStall(error) {
  const reason = error && error._crateFigmaApiFailureReason;
  return reason === 'timeout' || reason === 'figma-busy';
}

function figmaSplitIds(value, max = FIGMA_SPLIT_MAX_CURSOR_ITEMS) {
  if (!Array.isArray(value)) return null;
  const ids = [];
  for (const id of value) {
    if (typeof id !== 'string' || !FIGMA_SPLIT_ID_PATTERN.test(id)) return null;
    if (ids.length >= max) return null;
    ids.push(id);
  }
  return ids;
}

function figmaSplitNames(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const names = {};
  for (const [id, name] of Object.entries(value)) {
    if (typeof name === 'string' && FIGMA_SPLIT_ID_PATTERN.test(id)) {
      Object.defineProperty(names, id, { value: name, writable: true, enumerable: true, configurable: true });
    }
  }
  return names;
}

// The one shape of a split cursor, in memory and on disk.  `withNames`
// keeps the layer names (memory only); the stored form never has them.
// Anything malformed is no cursor (a new pass starts).
function normalizeFigmaSplitCursor(value, { withNames = false } = {}) {
  if (!value || typeof value !== 'object' || value.v !== 1) return null;
  const token = normalizeFigmaChangeToken(value.token);
  const scopeMode = value.scopeMode === 'current-page' ? 'current-page' : (value.scopeMode === 'entire-file' ? 'entire-file' : null);
  if (!scopeMode) return null;
  const pageId = value.pageId === null || value.pageId === undefined ? null : (figmaSplitIds([value.pageId], 1) || [])[0];
  if (scopeMode === 'current-page' && !pageId) return null;
  const restarts = Number.isSafeInteger(value.restarts) && value.restarts >= 0 && value.restarts <= FIGMA_SPLIT_MAX_RESTARTS
    ? value.restarts : null;
  if (restarts === null || !Array.isArray(value.queue) || !value.acc || typeof value.acc !== 'object') return null;
  let items = 0;
  const queue = [];
  for (const item of value.queue) {
    if (!item || typeof item !== 'object' || !FIGMA_SPLIT_ITEM_TYPES.has(item.t)) return null;
    const depth = Number.isSafeInteger(item.d) && item.d >= 0 && item.d <= FIGMA_SPLIT_MAX_DEPTH ? item.d : null;
    if (depth === null) return null;
    const ids = item.t === 'list-pages' || item.t === 'lookups' ? [] : figmaSplitIds(item.ids, FIGMA_LOOKUP_BATCH_IDS);
    if (!ids || ((item.t === 'pages' || item.t === 'nodes') && ids.length === 0) || (item.t === 'list' && ids.length !== 1)) return null;
    items += ids.length + 1;
    queue.push({ t: item.t, ids, d: depth, ...(item.page === true ? { page: true } : {}) });
  }
  const acc = {};
  for (const field of ['refs', 'nodes', 'missing', 'defined', 'remote']) {
    const ids = figmaSplitIds(value.acc[field] || []);
    if (!ids) return null;
    items += ids.length;
    acc[field] = ids;
  }
  if (items > FIGMA_SPLIT_MAX_CURSOR_ITEMS) return null;
  acc.containsNode = value.acc.containsNode === true;
  acc.parts = Number.isSafeInteger(value.acc.parts) && value.acc.parts >= 0 ? value.acc.parts : 0;
  if (withNames) {
    acc.refNames = figmaSplitNames(value.acc.refNames);
    acc.nodeNames = figmaSplitNames(value.acc.nodeNames);
  }
  // Fable L5 / Neon L2: the same redaction as every other stored Figma text.
  const pageName = typeof value.pageName === 'string' && value.pageName.trim()
    ? redactFigmaParserText(value.pageName.replace(/[\u0000-\u001f\u007f]/g, ' ')).trim().slice(0, 200) || null
    : null;
  return {
    v: 1,
    token,
    scopeMode,
    pageId,
    pageName,
    restarts,
    needsRecheck: value.needsRecheck === true,
    queue,
    acc,
  };
}

function figmaSplitCursorForStorage(cursor) {
  return normalizeFigmaSplitCursor(cursor, { withNames: false });
}

function figmaChangeTokensEqual(a, b) {
  const left = normalizeFigmaChangeToken(a);
  const right = normalizeFigmaChangeToken(b);
  return !!(left && right && left.source === right.source && left.version === right.version && left.touchedAt === right.touchedAt);
}

function figmaSplitError(reason, message) {
  return safeFigmaParserError(message, { reason, endpointCategory: 'file' });
}

// The split policy main passes for one read (PR-7's terms, see the caps
// above): the file's mode, its plan when open, and what started the read.
// Anything unknown is the cautious mode.
function normalizeFigmaSplitPolicy(value) {
  const policy = value && typeof value === 'object' ? value : {};
  const plan = FIGMA_SPLIT_OPEN_PLANS.has(policy.plan) ? policy.plan : null;
  let mode = FIGMA_SPLIT_MODES.has(policy.mode) ? policy.mode : 'unknown';
  if (mode === 'open' && !plan) mode = 'unknown';
  const trigger = typeof policy.trigger === 'string' ? policy.trigger : 'timer';
  return { mode, plan, trigger, automatic: !FIGMA_SPLIT_USER_TRIGGERS.has(trigger) };
}

// What one read knows and decides about splitting.  `input` comes from main
// (the stored hint, offer and cursor, the policy and the request gate);
// `output()` goes back to main to keep and store.
function createFigmaSplitContext(input, { changeToken = null, now = Date.now() } = {}) {
  if (!input || typeof input !== 'object') return null;
  const token = normalizeFigmaChangeToken(changeToken);
  const policy = normalizeFigmaSplitPolicy(input.policy);
  const gate = typeof input.gate === 'function' ? input.gate : null;
  const open = policy.mode === 'open';
  const capped = policy.mode === 'capped' || policy.mode === 'capped-seat';
  const state = {
    hint: input.hint === 'split' ? 'split' : null,
    hintSetAt: Number.isSafeInteger(input.hintSetAt) && input.hintSetAt >= 0 ? input.hintSetAt : null,
    refusals: Number.isSafeInteger(input.refusals) && input.refusals >= 0 ? Math.min(input.refusals, 10) : 0,
    offeredAt: Number.isSafeInteger(input.offeredAt) && input.offeredAt >= 0 ? input.offeredAt : null,
    // Fix round 1 (Fable F1 / Neon B1): the page a Current Page file's split
    // state is about.  A failed read clears the stored page lock, so a
    // node-only link would otherwise lose the page it needs to hold or resume.
    pageId: typeof input.pageId === 'string' && FIGMA_SPLIT_ID_PATTERN.test(input.pageId) ? input.pageId : null,
    cursor: normalizeFigmaSplitCursor(input.cursor, { withNames: true }),
  };
  // Unknown plan or seat: a Scan Now after the offer was shown is the
  // user's go-ahead for one pass.
  const consent = policy.mode === 'unknown' && policy.trigger === 'manual' && state.offeredAt !== null;
  const cap = open
    ? (policy.automatic ? FIGMA_SPLIT_CAPS.openAutomatic[policy.plan] : FIGMA_SPLIT_CAPS.openUser[policy.plan])
    : (consent ? FIGMA_SPLIT_CAPS.unknownConsent : 0);
  const reserve = open && policy.automatic ? FIGMA_SPLIT_CAPS.openReserve[policy.plan] : 0;
  const context = {
    token,
    policy,
    cap,
    // Every Tier 1 request this read sends.  A `?depth=1` version check fed
    // this read, so it counts too; /meta is Tier 3 and never counts.
    used: token && token.source === 'depth1' ? 1 : 0,
    // Set once the read reads in parts: the cap then bounds `used`.
    inPass: false,
    // Structural round (Bryant, 2026-12-03): set once Figma refused any
    // scoped request of this read (a size or bare 400, or the byte fuse).
    // From then on this read never falls back to the whole file.
    scopedRefusalSeen: false,
    noteScopedAnswer(error) {
      if (isFigmaSplitTrigger(error) && !isFigmaSplitStall(error)) context.scopedRefusalSeen = true;
      return error;
    },
    // Splitting goes straight to the parts while the hint is fresh.  An
    // open file tries one whole read again once a day; any other file only
    // on a user's read, once in 30 days.
    get useHint() {
      if (state.hint !== 'split') return false;
      const age = Number.isSafeInteger(state.hintSetAt) ? now - state.hintSetAt : 0;
      if (open) return age < FIGMA_SPLIT_HINT_REPROBE_MS;
      return policy.automatic || age < FIGMA_SPLIT_CAUTIOUS_REPROBE_MS;
    },
    // The page to start a Current Page read with when nothing else names one.
    // Structural round (Astra r4 M4): a read position belongs to its version.
    // A cursor of another version never overrides a page noted since (a
    // newly resolved page); a cursor of this version keeps its page.
    get knownPageId() {
      const cursor = state.cursor;
      const cursorPageId = cursor && cursor.scopeMode === 'current-page' && cursor.pageId ? cursor.pageId : null;
      if (cursorPageId && (!state.pageId || figmaChangeTokensEqual(cursor.token, token))) return cursorPageId;
      return state.pageId || cursorPageId;
    },
    notePage(pageId) {
      if (typeof pageId === 'string' && FIGMA_SPLIT_ID_PATTERN.test(pageId)) state.pageId = pageId;
    },
    // Before a node read (a Current Page link with no known page): a file
    // that must hold sends nothing, as its page read would not.
    planForNode() {
      if (open || consent) return 'read';
      return state.hint === 'split' && context.useHint ? 'hold' : 'read';
    },
    // Whether this target resumes a cursor of this version and scope.
    hasCursorFor(target) {
      const cursor = state.cursor;
      return !!(cursor && cursor.scopeMode === target.scopeMode &&
        (target.scopeMode !== 'current-page' || cursor.pageId === target.pageId) &&
        figmaChangeTokensEqual(cursor.token, token));
    },
    // What this read does for a target: 'pass' (read in parts now), 'whole'
    // (the whole read first) or 'hold' (send nothing; see holdError).  Only
    // an open file splits, resumes or restarts by itself.
    planFor(target) {
      const resume = context.hasCursorFor(target);
      if (!resume && !context.useHint) return 'whole';
      if (open) return 'pass';
      return consent ? 'pass' : 'hold';
    },
    // After Figma refused the whole read: whether the same call goes on to
    // read in parts.  A stall splits only an open file.
    passAfterRefusal(error = null) {
      if (open) return true;
      return consent && !isFigmaSplitStall(error);
    },
    // The answer of a whole read that does not go on to a pass: a stall keeps
    // today's "did not finish in time" answer; a refusal holds.
    refusalError(target, error) {
      if (isFigmaSplitStall(error)) return error;
      return context.holdError(target);
    },
    // The INCOMPLETE answer of a read that sends nothing more: a capped file
    // never splits; an unknown one shows the offer (and records it), or says
    // how far its last pass got.
    holdError(target) {
      if (capped) {
        const reason = policy.mode === 'capped-seat' ? 'split-capped-seat' : 'split-capped';
        return figmaSplitError(reason, FIGMA_SPLIT_COPY[reason]);
      }
      if (state.offeredAt === null) state.offeredAt = now;
      if (context.hasCursorFor(target) && state.cursor.acc.parts > 0) {
        return figmaSplitError('split-paused', FIGMA_SPLIT_COPY['split-paused']);
      }
      return figmaSplitError('split-offer', FIGMA_SPLIT_COPY['split-offer']);
    },
    // A pass stopped at its cap (or for a token it may not wait for).
    capError() {
      const reason = open ? 'split-incomplete' : 'split-paused';
      return figmaSplitError(reason, FIGMA_SPLIT_COPY[reason]);
    },
    // Fix round 1 (Neon B2): lookups that did not finish inside a pass end
    // the pass INCOMPLETE, never as a read document.
    lookupError(failure) {
      const reason = failure && typeof failure.reason === 'string' ? failure.reason : 'incomplete';
      if (reason === 'split-paused' || reason === 'split-incomplete') return context.capError();
      // Fable R2-3 / Neon R2-L1: a stalled lookup on a file that is not open
      // promises no automatic retry: the pass is paused, as for a stalled part.
      if (!open && (reason === 'timeout' || reason === 'figma-busy')) return context.capError();
      if (reason === 'rate-limited') return context.waitError(failure.retryAfterMs);
      return figmaSplitError(reason, 'Component lookups did not finish for a tracked Figma file.');
    },
    waitError(retryAfterMs) {
      return safeFigmaParserError('Figma asked Crate to wait before reading this file again.', {
        reason: 'rate-limited',
        endpointCategory: 'file',
        retryAfterMs: Number.isSafeInteger(retryAfterMs) ? retryAfterMs : null,
      });
    },
    // Fix round 1 (Neon M2): an active Retry-After stops every request of the
    // read, in a pass or not, /meta included.  Outside a pass only the stop
    // applies: the read's own admission took its token.
    checkStop() {
      if (!gate) return;
      let answer = null;
      try {
        answer = gate({ inPass: false, automatic: policy.automatic, reserve: 0, plan: policy.plan });
      } catch (_) {
        // Fable R2-4: a gate that cannot answer holds, as inside a pass.
        throw context.capError();
      }
      if (answer && answer.stop) throw context.waitError(answer.retryAfterMs);
    },
    // Called before every Tier 1 request of this read.  In a pass: the cap,
    // then the gate (an active Retry-After stops; a token not yet there
    // stops an automatic pass and paces a user's pass).
    async beforeRequest(signal = null) {
      if (!context.inPass) {
        context.checkStop();
        context.used += 1;
        return;
      }
      for (;;) {
        if (signal && signal.aborted) {
          throw safeFigmaParserError('The Figma read was stopped.', { reason: 'timeout', endpointCategory: 'file' });
        }
        if (context.used >= cap) throw context.capError();
        let answer = null;
        try {
          answer = gate ? gate({ inPass: true, automatic: policy.automatic, reserve, plan: policy.plan }) : null;
        } catch (_) {
          throw context.capError();
        }
        if (answer && answer.stop) throw context.waitError(answer.retryAfterMs);
        const waitMs = answer && Number.isSafeInteger(answer.waitUntil) ? answer.waitUntil - Date.now() : 0;
        if (waitMs > 0) {
          if (policy.automatic || waitMs > FIGMA_SPLIT_MAX_PACE_WAIT_MS) throw context.capError();
          await abortableFigmaDelay(waitMs, signal);
          continue;
        }
        context.used += 1;
        return;
      }
    },
    // A whole read (of the file, or of the page) answered or refused.
    // A stall or Figma's "busy" is not a refusal and never sets the hint
    // (plan v4.7, Fable F3).  For a file not known to be open, any HTTP
    // refusal (a size 400 or a bare 400) is the first refusal the caps
    // decision stops at, so it sets the hint at once (fix round 2 addendum).
    // An open file needs the byte fuse or a repeated refusal (plan v4.7).
    noteWholeRead(error) {
      if (!error) {
        state.hint = null;
        state.hintSetAt = null;
        state.refusals = 0;
        state.offeredAt = null;
        state.pageId = null;
        return;
      }
      if (isFigmaSplitStall(error)) return;
      const reason = error._crateFigmaApiFailureReason;
      if (reason !== 'response-too-large') state.refusals = Math.min(10, state.refusals + 1);
      if (!open || reason === 'response-too-large' || state.refusals >= 2 || state.hint === 'split') {
        state.hint = 'split';
        state.hintSetAt = now;
      }
    },
    // The cursor for this target: the stored one, or a new pass.  For an
    // open file, a version change after a pass had read parts counts as a
    // restart (at most two); any other pass is the user's and starts fresh.
    cursorFor(target) {
      if (context.hasCursorFor(target)) return state.cursor;
      const previous = state.cursor;
      const sameScope = previous && previous.scopeMode === target.scopeMode &&
        (target.scopeMode !== 'current-page' || previous.pageId === target.pageId);
      let restarts = 0;
      // Neon M1 / Fable L1: a cursor a restart left (no parts yet) still
      // carries its restarts, so the bound holds while edits continue.
      if (open && sameScope && (previous.acc.parts > 0 || previous.restarts > 0)) {
        if (previous.restarts >= FIGMA_SPLIT_MAX_RESTARTS) {
          state.cursor = null;
          return null;
        }
        restarts = previous.restarts + 1;
      }
      state.cursor = context.freshCursor(target, restarts, token);
      return state.cursor;
    },
    // The file changed under a pass.  Open: start again (at most twice).
    // Otherwise the pass ends; the next one needs another Scan Now.
    restartError(target, cursor, liveToken) {
      if (!open) {
        state.cursor = null;
        return figmaSplitError('split-changed', FIGMA_SPLIT_COPY['split-changed']);
      }
      if (cursor.restarts >= FIGMA_SPLIT_MAX_RESTARTS) {
        state.cursor = null;
        return figmaSplitError('file-changed', 'The Figma file changed during the scan.');
      }
      state.cursor = context.freshCursor(target, cursor.restarts + 1, liveToken || cursor.token);
      return figmaSplitError('split-restart', FIGMA_SPLIT_COPY['split-restart']);
    },
    freshCursor(target, restarts, cursorToken) {
      return {
        v: 1,
        token: cursorToken,
        scopeMode: target.scopeMode,
        pageId: target.scopeMode === 'current-page' ? target.pageId : null,
        pageName: null,
        restarts,
        needsRecheck: false,
        queue: target.scopeMode === 'current-page'
          ? [{ t: 'list', ids: [target.pageId], d: 0, page: true }]
          : [{ t: 'list-pages', ids: [], d: 0 }],
        acc: { refs: [], nodes: [], missing: [], defined: [], remote: [], containsNode: false, parts: 0, refNames: {}, nodeNames: {} },
      };
    },
    save(cursor) { state.cursor = cursor; },
    output() {
      return {
        splitMode: state.hint,
        splitModeSetAt: state.hint ? state.hintSetAt : null,
        splitRefusals: state.refusals,
        // Neon L3: the offer is kept while shown, with or without the hint.
        splitOfferedAt: state.offeredAt,
        splitPageId: state.hint || state.offeredAt !== null || state.cursor ? context.knownPageId : null,
        cursor: state.cursor,
        restartCount: state.cursor ? state.cursor.restarts : 0,
        tier1Requests: context.used,
      };
    },
  };
  return context;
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
        proc.kill();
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
  const clean = (part) => {
    if (part === null || part === undefined) return null;
    const text = String(part).trim();
    return text && text.length <= 64 && /^[\w:.+-]+$/.test(text) ? text : null;
  };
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
    return `Figma did not finish sending this file in time. Crate will try again on the next scan. ${tail}`;
  }
  if (failureReason === 'status-400') {
    return `Figma declined to send this file. Very large files can cause this. ${tail}`;
  }
  // PR-6: a file read in parts, or one Crate will not read in parts.  Fable
  // L7: the tail must not contradict "use Scan Now" with "in this session".
  if (Object.prototype.hasOwnProperty.call(FIGMA_SPLIT_COPY, failureReason)) {
    const splitTail = failureReason === 'split-capped' || failureReason === 'split-capped-seat'
      ? 'No Figma assets from this file are captured.'
      : 'Until then, no Figma assets from this file are captured.';
    return `${FIGMA_SPLIT_COPY[failureReason]} ${splitTail}`;
  }
  if (failureReason === 'file-changed') {
    return 'File changed during scan — Crate will retry when edits pause.';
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
    // Stream limits can only be LOWERED (a test seam for the byte fuse).
    const lower = options && options.streamLimits && typeof options.streamLimits === 'object' ? options.streamLimits : null;
    this.streamLimits = lower
      ? Object.freeze(Object.fromEntries(Object.entries(FIGMA_STREAM_LIMITS).map(([key, value]) => [
        key,
        Number.isSafeInteger(lower[key]) && lower[key] > 0 ? Math.min(value, lower[key]) : value,
      ])))
      : FIGMA_STREAM_LIMITS;
  }

  static configureCredentialStore(credentialStore) {
    configuredCredentialStore = credentialStore || null;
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
    // Figma API limits to 500 IDs per request
    const batches = this._chunkArray(imageNodeIds, 500);

    for (const batch of batches) {
      try {
        const imagesData = await this._fetchAPI(
          `/images/${fileKey}?ids=${batch.join(',')}&format=png&scale=2`,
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
          fetchImpl: fetch,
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
    try {
      const { response, buffer, errorBody } = await fetchBufferWithLimits({
        fetchImpl: fetch,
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

  /**
   * Recursively find nodes with image fills or export settings.
   * @private
   */
  _findImageNodes(node, nodeIds, nodeNames) {
    if (!node) return;

    // Check if node has export settings or image fills
    const hasExport = node.exportSettings && node.exportSettings.length > 0;
    const hasImageFill = node.fills && node.fills.some(f => f.type === 'IMAGE');
    if (hasExport || hasImageFill) {
      nodeIds.push(node.id);
      nodeNames[node.id] = node.name || node.id;
    }

    // Recurse into children
    if (node.children) {
      for (const child of node.children) {
        this._findImageNodes(child, nodeIds, nodeNames);
      }
    }
  }

  /**
   * Recursively collect IMAGE fill refs from the file tree.
   * @private
   */
  _findImageFillRefs(node, imageRefs, refNames) {
    if (!node) return;

    if (Array.isArray(node.fills)) {
      for (const fill of node.fills) {
        if (!fill || fill.type !== 'IMAGE' || !fill.imageRef) continue;
        imageRefs.add(fill.imageRef);
        if (!refNames[fill.imageRef]) {
          refNames[fill.imageRef] = node.name || node.id || fill.imageRef;
        }
      }
    }

    if (node.children) {
      for (const child of node.children) {
        this._findImageFillRefs(child, imageRefs, refNames);
      }
    }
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
    if (!node) return;

    this._addNodeReference(node.componentId, nodeIds);

    if (node.componentProperties && typeof node.componentProperties === 'object') {
      for (const property of Object.values(node.componentProperties)) {
        if (!property || typeof property !== 'object') continue;
        this._addNodeReference(property.value, nodeIds);
        this._addNodeReference(property.defaultValue, nodeIds);
      }
    }

    if (node.componentPropertyDefinitions && typeof node.componentPropertyDefinitions === 'object') {
      for (const definition of Object.values(node.componentPropertyDefinitions)) {
        if (!definition || typeof definition !== 'object') continue;
        this._addNodeReference(definition.defaultValue, nodeIds);
      }
    }

    if (node.children) {
      for (const child of node.children) {
        this._findReferencedNodeIds(child, nodeIds);
      }
    }
  }

  /**
   * Collect image fills from a scoped page plus local component nodes reachable from it.
   * Preserves Current Page Only while keeping instance/component dependencies intact.
   * @private
   */
  _findScopedImageFillRefs(scopedRoot, document, imageRefs, refNames) {
    this._findImageFillRefs(scopedRoot, imageRefs, refNames);

    const pendingNodeIds = new Set();
    const visitedNodeIds = new Set();
    this._findReferencedNodeIds(scopedRoot, pendingNodeIds);

    while (pendingNodeIds.size > 0) {
      const nodeId = pendingNodeIds.values().next().value;
      pendingNodeIds.delete(nodeId);

      if (visitedNodeIds.has(nodeId)) continue;
      visitedNodeIds.add(nodeId);

      const referencedNode = this._findNodeById(document, nodeId);
      if (!referencedNode) continue;

      this._findImageFillRefs(referencedNode, imageRefs, refNames);

      const nestedNodeIds = new Set();
      this._findReferencedNodeIds(referencedNode, nestedNodeIds);
      for (const nestedNodeId of nestedNodeIds) {
        if (!visitedNodeIds.has(nestedNodeId)) {
          pendingNodeIds.add(nestedNodeId);
        }
      }
    }
  }

  /**
   * Recursively find a node by id.
   * @private
   */
  _findNodeById(node, targetId) {
    if (!node || !targetId) return null;
    if (node.id === targetId) return node;
    if (!Array.isArray(node.children)) return null;

    for (const child of node.children) {
      const match = this._findNodeById(child, targetId);
      if (match) return match;
    }

    return null;
  }

  /**
   * Recursively find the top-level CANVAS page containing the target node.
   * @private
   */
  _findEnclosingPage(node, targetId, currentPage = null) {
    if (!node || !targetId) return null;

    const nextPage = node.type === 'CANVAS' ? node : currentPage;
    if (node.id === targetId) {
      return node.type === 'CANVAS' ? node : nextPage;
    }
    if (!Array.isArray(node.children)) return null;

    for (const child of node.children) {
      const match = this._findEnclosingPage(child, targetId, nextPage);
      if (match) return match;
    }

    return null;
  }

  /**
   * Split array into chunks.
   * @private
   */
  _chunkArray(array, size) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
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

  // PR-6: the split cursor's one shape (memory and disk), and the per-pass
  // Tier 1 caps.  Static, so main reaches them through FigmaParser alone.
  static normalizeSplitCursor(value, options = {}) {
    return normalizeFigmaSplitCursor(value, options);
  }

  static splitCursorForStorage(value) {
    return figmaSplitCursorForStorage(value);
  }

  static get SPLIT_CAPS() {
    return FIGMA_SPLIT_CAPS;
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
      /(?:https?:\/\/)?(?:www\.|embed\.)?figma\.com\/(?:file|design|board|slides|deck)\/([a-zA-Z0-9_-]+)/i,
      /^figma:\/\/(?:file|design|board|slides|deck)\/([a-zA-Z0-9_-]+)/i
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
        if (match) addMatch(match[1], 0, 'direct-route');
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

    if (!normalized.includes(':') && /^[0-9]+(?:-[0-9]+)+$/.test(normalized)) {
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

  _resolveScopeRoot(document, scopeEntry = null) {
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
      const matchedNode = this._findNodeById(document, requestedPageId);
      if (matchedNode && matchedNode.type === 'CANVAS') {
        pageNode = matchedNode;
      }
    }

    if (!pageNode && requestedNodeId) {
      pageNode = this._findEnclosingPage(document, requestedNodeId);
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
      const userData = await this._fetchAPI('/me', token, apiBudget,
        options && options.signal ? { signal: options.signal } : {});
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
  async verifyTokenCandidate(token) {
    const candidate = normalizeToken(token);
    if (!candidate) {
      return { valid: false, reason: 'invalid-token' };
    }
    if (!fetch) return { valid: false, reason: 'request-failed' };

    try {
      await this._fetchAPI('/me', candidate);
      return { valid: true };
    } catch (error) {
      const reason = Number.isInteger(error && error._crateFigmaApiStatus)
        ? figmaApiFailureReasonFromStatus(error._crateFigmaApiStatus)
        : classifyFigmaParserFailure(error);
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
      const depthOne = async () => {
        const data = await this._fetchAPI(`/files/${fileKey}?depth=1`, token, apiBudget, { signal });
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
        if (!(options && options.noMeta === true)) {
          try {
            const meta = await this._fetchAPI(`/files/${fileKey}/meta`, token, apiBudget, { signal });
            const file = meta && typeof meta.file === 'object' && meta.file ? meta.file : {};
            changeToken = normalizeFigmaChangeToken({ source: 'meta', version: file.version, touchedAt: file.last_touched_at });
            return { valid: true, scope: entireFileLinkScope(), changeToken, metaUnavailable: false };
          } catch (metaError) {
            const metaReason = classifyFigmaParserFailure(metaError);
            // 401 and 429 never fall back: the token is bad or Figma is pacing us.
            if (metaReason !== 'access-denied' && metaReason !== 'file-not-found') throw metaError;
            metaUnavailable = true;
            metaRefused = metaReason === 'access-denied';
          }
        }
        try {
          ({ changeToken } = await depthOne());
        } catch (depthError) {
          // 403 on both version requests: ask /me once whether the token
          // itself was rejected (as scans do).
          if (metaRefused && classifyFigmaParserFailure(depthError) === 'access-denied') {
            try {
              await this._fetchAPI('/me', token, apiBudget, { signal });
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
        return { valid: true, scope: entireFileLinkScope(), changeToken, metaUnavailable };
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

      const { data, changeToken } = await depthOne();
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

      const location = await this._locateNodePageByStream(fileKey, token, requestedNodeId, { signal, deadlineAt });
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
  async _locateNodePageByStream(fileKey, token, nodeId, { signal = null, deadlineAt = null } = {}) {
    const endpoint = `/files/${fileKey}?ids=${encodeURIComponent(nodeId)}`;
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
        const data = await this._fetchAPI(endpoint, token, null, { signal: local.signal });
        const bytes = Buffer.from(JSON.stringify(data), 'utf8');
        for (let offset = 0; offset < bytes.length && !located; offset += FIGMA_LINK_CHECK_LIMITS.seamPieceBytes) {
          await reader.write(bytes.subarray(offset, offset + FIGMA_LINK_CHECK_LIMITS.seamPieceBytes));
        }
        if (located) return { status: 'located', ...located };
        const summary = await reader.end();
        return located ? { status: 'located', ...located } : fromSummary(summary);
      }
      const { response, errorBody } = await fetchStreamWithLimits({
        fetchImpl: fetch,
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
    // Structural round (Astra r4 H3): the account wait is asked again right
    // before this Tier 1 request.  A wait another read recorded meanwhile (a
    // package scan's 429) stops it, and this scan, as a 429 would.
    const checkTier1Wait = () => {
      const gate = options && typeof options.tier1Gate === 'function' ? options.tier1Gate : null;
      if (!gate) return;
      let answer = null;
      try {
        answer = gate();
      } catch (_) {
        answer = { stop: 'gate-failed', retryAfterMs: null };
      }
      if (!answer || !answer.stop) return;
      const retryAfterMs = Number.isSafeInteger(answer.retryAfterMs) && answer.retryAfterMs > 0 ? answer.retryAfterMs : null;
      markFigmaScanRateLimited(apiBudget, retryAfterMs);
      throw safeFigmaParserError('Figma asked Crate to wait before reading this file again.', {
        reason: 'rate-limited',
        endpointCategory: 'file',
        retryAfterMs,
      });
    };
    const depthOneMetadata = async (metaUnavailable) => {
      checkTier1Wait();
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
      try {
        return await depthOneMetadata(true);
      } catch (e) {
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
        })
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
      if (options && options.noDepthFallback === true) return recordFailure(metaErr);
      // 403/404 on /meta: try the Tier 1 depth=1 source once.
      try {
        return await depthOneMetadata(true);
      } catch (e) {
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
        if (!existing.changeToken && fileRecord.changeToken) existing.changeToken = fileRecord.changeToken;
        if (fileRecord.metaUnavailable === true) existing.metaUnavailable = true;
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
      for (const [trackedIndex, fileKey] of fileKeys.entries()) {
        if (isFigmaScanRateLimited(apiBudget)) break;
        const candidateDiagnostic = {
          metadataStatus: 'not-attempted'
        };
        // Fix round 4 (Astra r3 finding 2): a capped hold sends no Tier 1
        // version check.  The file goes on with no version, and its read
        // holds at once with the capped copy (nothing is sent).
        const cappedHold = options.cappedHoldKeys instanceof Set && options.cappedHoldKeys.has(fileKey);
        const heldRecord = extra => ({
          key: fileKey,
          name: `Tracked File ${trackedKeyIndex.get(fileKey) != null ? trackedKeyIndex.get(fileKey) + 1 : ''}`.trim(),
          lastModified: null,
          lastModifiedMs: Number.NEGATIVE_INFINITY,
          thumbnailUrl: null,
          projectName: 'Tracked File',
          teamName: 'Manual',
          trackedIndex,
          ...extra,
        });
        if (cappedHold && options.noMeta === true) {
          candidateDiagnostic.metadataStatus = 'held';
          candidateDiagnostics.push(candidateDiagnostic);
          upsertRecentFile(heldRecord({}), { isTracked: true, discoverySource: 'tracked' });
          continue;
        }
        const meta = await this.getFileMetadata(fileKey, candidateDiagnostic, apiBudget, {
          token,
          signal: options.signal || null,
          noMeta: options.noMeta === true,
          noDepthFallback: options.noDepthFallback === true || cappedHold,
          tier1Gate: options.tier1Gates instanceof Map ? options.tier1Gates.get(fileKey) || null : null,
        });
        if (!meta && cappedHold && ['access-denied', 'file-not-found'].includes(candidateDiagnostic.metadataFailureReason)) {
          // /meta (Tier 3) was denied: as for any token without /meta, but
          // without the Tier 1 fallback.  Structural round (Astra r4 H1): one
          // file's 403 or 404 is about that file, never the token: only a
          // Tier 1 read that succeeded after a denied /meta (the established
          // evidence, as before PR-6) marks the token as lacking /meta.
          candidateDiagnostic.metadataStatus = 'held';
          candidateDiagnostics.push(candidateDiagnostic);
          upsertRecentFile(heldRecord({}), { isTracked: true, discoverySource: 'tracked' });
          continue;
        }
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
          trackedIndex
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
    const testSeam = this._fetchAPI !== FigmaParser.prototype._fetchAPI;
    const split = options && options.split && !testSeam ? options.split : null;
    if (!isCurrentPage || testSeam) {
      if (!isCurrentPage && split) return this._readEntireFileSummary(fileKey, token, scopeEntry, apiBudget, options);
      return this._readFigmaDocumentSummary(fileKey, token, scopeEntry, apiBudget, options);
    }
    const requestedPageId = FigmaParser.normalizeNodeId(scopeEntry.requestedPageId);
    const requestedNodeId = FigmaParser.normalizeNodeId(scopeEntry.requestedNodeId);
    const warning = typeof scopeEntry.warning === 'string' ? scopeEntry.warning : null;
    if (!requestedPageId && !requestedNodeId) {
      // Nothing to scope to: the same unresolved result, without a read.
      const scope = this._resolveScopeRoot(null, scopeEntry);
      delete scope.rootNode;
      return { scope, version: null, imageRefs: [], refNames: {}, imageNodeIds: [], nodeNames: {}, missingNodeIds: [], remoteIds: [] };
    }
    // Fix round 1 (Fable F1 / Neon B1): after a failed read the stored lock is
    // cleared, so the split state's page is the start for a node-only link.
    // The page is still confirmed to hold the node, as any stored page is.
    // Fix round 4 (Astra r3 finding 4): the split state's page comes before
    // the stored row's lock.  It is newer whenever it is set: a whole page
    // read that Figma sent clears it, and a package scan can record it
    // without writing the row.  A hold must never note the older page.
    const knownPageId = requestedPageId ||
      (split ? FigmaParser.normalizeNodeId(split.knownPageId) : null) ||
      FigmaParser.normalizeNodeId(scopeEntry.knownPageId) ||
      FigmaParser.normalizeNodeId(scopeEntry.lockedPageId);
    const readPage = (pageId, extra = {}) => this._streamFigmaSummary(
      `/files/${fileKey}?ids=${encodeURIComponent(pageId)}`,
      token,
      { scopeMode: 'current-page', requestedPageId: pageId, requestedNodeId: null, warning, ...extra },
      apiBudget,
      options
    );
    // PR-6: a page Figma refuses to send whole is read in parts (frames).
    // `confirmNodeId` asks the parts whether they hold the node.
    // `nodeFallback`: the caller finds the node again when Figma rejects this
    // page (a stored page with a node, #374 Neon L4).
    const pageTarget = (pageId, extra = {}) => ({
      scopeMode: 'current-page',
      pageId,
      confirmNodeId: extra.confirmNode ? requestedNodeId : null,
      warning,
    });
    // A page read Figma refused: the split state records it, then the file
    // holds (or stops with today's answer for a stall) or reads in parts.
    // Fix round 3: also used for a stored page's bare 400 once the node read
    // shows the page still holds the node, so the page is never sent twice.
    const afterPageRefusal = (pageId, extra, error) => {
      const target = pageTarget(pageId, extra);
      split.noteWholeRead(error);
      if (!split.passAfterRefusal(error)) {
        if (!isFigmaSplitStall(error)) split.notePage(pageId);
        throw split.refusalError(target, error);
      }
      split.notePage(pageId);
      return this._runFigmaSplitPass(fileKey, token, target, apiBudget, options);
    };
    const readPageOrSplit = async (pageId, extra = {}, { nodeFallback = false } = {}) => {
      if (!split) return readPage(pageId, extra);
      const target = pageTarget(pageId, extra);
      const plan = split.planFor(target);
      if (plan !== 'whole') split.notePage(pageId);
      if (plan === 'hold') throw split.holdError(target);
      if (plan === 'pass') return this._runFigmaSplitPass(fileKey, token, target, apiBudget, options);
      try {
        const summary = await readPage(pageId, extra);
        split.noteWholeRead(null);
        split.save(null);
        return summary;
      } catch (error) {
        split.noteScopedAnswer(error);
        if (!isFigmaSplitTrigger(error, options && options.signal)) throw error;
        // Neon M4: a bare 400 on a STORED page is a rejected page: its node is
        // found again (#374 Neon L4), a read of something else.  Fix round 2:
        // on any other page it is a refusal like any 400.  PR-3b-3's
        // whole-document fallback would send the refused page again inside
        // the whole file, a second Tier 1 request in the same scan.
        if (nodeFallback && error._crateFigmaApiFailureReason === 'status-400') throw error;
        return afterPageRefusal(pageId, extra, error);
      }
    };
    const nodeNotFound = (summary) => ({
      ...summary,
      scope: {
        ...summary.scope,
        lockStatus: 'unresolved',
        lockedPageId: null,
        lockedPageName: null,
        statusReason: FIGMA_SCOPE_REASONS.REQUESTED_NODE_NOT_FOUND,
        warning: warning || currentPageScopeWarning(FIGMA_SCOPE_REASONS.REQUESTED_NODE_NOT_FOUND),
      },
      imageRefs: [],
      refNames: {},
      imageNodeIds: [],
      nodeNames: {},
      missingNodeIds: [],
    });
    let rejectedStoredPage = null;
    // The stored page's own answer, handled as its refusal or its rejection,
    // with no second read of that page in this scan.
    const settleStoredPage = () => {
      if (split && isFigmaSplitTrigger(rejectedStoredPage, options && options.signal)) {
        return afterPageRefusal(knownPageId, { requestedNodeId, confirmNode: true }, rejectedStoredPage);
      }
      throw rejectedStoredPage;
    };
    try {
      let pageSummary = null;
      if (knownPageId) {
        const fromLink = !!requestedPageId;
        const confirmNode = !requestedPageId && !!requestedNodeId;
        // Fix round 3 (Fable R2-1 / Neon R2-B1a): when the link's node IS the
        // stored page, a node read would send the same request again, so the
        // page's answer stands: a bare 400 is its refusal, a 404 goes to the
        // whole-document walk (PR-3b-3), never the identical read twice.
        const nodeIsPage = !!requestedNodeId && requestedNodeId === knownPageId;
        let summary = null;
        try {
          summary = await readPageOrSplit(knownPageId, confirmNode ? { requestedNodeId, confirmNode: true } : {},
            { nodeFallback: !fromLink && !!requestedNodeId && !nodeIsPage });
        } catch (error) {
          // #374 Neon L4: a STORED page Figma rejects (404, or a bare 400)
          // means the node is found again, not a whole-document read.
          if (fromLink || !requestedNodeId || nodeIsPage || !isFigmaScopedRequestRejected(error)) throw error;
          // Kept: if the node is still on this page, this answer is the page's
          // refusal (Fable R2-1 / Neon R2-B1b), not a reason to read it again.
          rejectedStoredPage = error;
        }
        if (summary) {
          if (fromLink) {
            // #374 Neon M1 / Fable L4: a link page that is not there falls
            // back to the node's page, as the whole-document walk does.
            if (summary.scope.lockStatus === 'locked' || !requestedNodeId) pageSummary = summary;
          } else if (summary.scope.lockStatus === 'locked' && summary.nodeOnPage === true &&
              summary.scope.lockedPageId === knownPageId) {
            // A stored page stands only if it still holds the node (#374 Neon L1:
            // and it is the page that was asked for).
            pageSummary = summary;
          }
        }
      }
      if (!pageSummary) {
        // Fix round 1 (Fable F1 / Neon B1): a file that must hold sends no
        // node read either.  The read itself passes the meter and the gate.
        if (split && split.planForNode() === 'hold') {
          throw split.holdError({ scopeMode: 'current-page', pageId: null });
        }
        let nodeSummary = null;
        try {
          nodeSummary = await this._streamFigmaSummary(
            `/files/${fileKey}?ids=${encodeURIComponent(requestedNodeId)}`,
            token,
            { scopeMode: 'current-page', requestedPageId: null, requestedNodeId, warning },
            apiBudget,
            options
          );
        } catch (error) {
          if (split) split.noteScopedAnswer(error);
          // Fix round 3: a node read that cannot tell where the node is after
          // the stored page's bare 400 leaves that 400 as the refusal; the
          // whole-document fallback would send the refused page again.
          // Fix round 4 (Astra r3 finding 1, Neon R3-L1): only after the
          // stored page's own REFUSAL (a split trigger), and only when the node
          // read cannot place the node (refused, stalled, or the node itself
          // rejected: a 404 or a bare 400).  A 403, 401 or 429 propagates; a
          // stored page that was merely missing (404) keeps the node's answer.
          const pageRefused = !!(split && rejectedStoredPage && isFigmaSplitTrigger(rejectedStoredPage, options && options.signal));
          if (!pageRefused || !(isFigmaSplitTrigger(error, options && options.signal) || isFigmaScopedRequestRejected(error))) throw error;
        }
        if (nodeSummary && (nodeSummary.scope.lockStatus !== 'locked' || nodeSummary.requestedNodeIsPage)) {
          // Not found (today's reason), or the node is the page itself.
          pageSummary = nodeSummary;
        } else {
          const resolvedPageId = nodeSummary ? nodeSummary.scope.lockedPageId : knownPageId;
          // #374 Fable L2: the page read confirms the node is still there.
          // Fix round 3: unless that page is the stored page Figma just
          // answered; its answer stands (no identical request twice).
          pageSummary = rejectedStoredPage && resolvedPageId === knownPageId
            ? await settleStoredPage()
            : await readPageOrSplit(resolvedPageId, { requestedNodeId, confirmNode: true });
          if (pageSummary.scope.lockStatus !== 'locked' || pageSummary.nodeOnPage !== true ||
              pageSummary.scope.lockedPageId !== resolvedPageId) {
            // The page went away, or the node moved, between the two reads.
            pageSummary = nodeNotFound(pageSummary);
          }
        }
      }
      if (pageSummary.scope.lockStatus !== 'locked') return pageSummary;
      // A split pass looked up its components itself.
      if (pageSummary.readStrategy === 'split') return pageSummary;
      return await this._resolveComponentLookups(fileKey, token, pageSummary, scopeEntry, apiBudget, options);
    } catch (error) {
      // Structural round (Bryant, 2026-12-03): the one whole-document
      // fallback of a page-scoped read (PR-3b-3's walk, for a page or node
      // Figma no longer has).  Never once Figma refused a scoped request of
      // this read (a size or bare 400, or the byte fuse: this error or any
      // before it), and never once a pass started: the refusal settles
      // through the split state (offer, capped copy or pass) or stands as the
      // scoped failure, and a pass's own failure stands.
      if (split) split.noteScopedAnswer(error);
      if (isFigmaScopedRequestRejected(error) && !(split && (split.scopedRefusalSeen || split.inPass))) {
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
    const lockedPageId = pageSummary.scope.lockedPageId;
    const split = options && options.split ? options.split : null;
    // Not in split mode (§5.3): a file read in parts, or one whose split hint
    // is set, is never read whole for its lookups.
    // Structural round: nor after Figma refused a scoped request of this read.
    if (missing.size > FIGMA_LOOKUP_FULL_READ_THRESHOLD && !(options && options.splitMode) && !(split && (split.useHint || split.scopedRefusalSeen))) {
      try {
        const full = await this._readFigmaDocumentSummary(fileKey, token, {
          scopeMode: 'current-page',
          requestedPageId: lockedPageId,
          requestedNodeId: null,
          warning: typeof scopeEntry.warning === 'string' ? scopeEntry.warning : null,
        }, apiBudget, options);
        if (split) split.noteWholeRead(null);
        return { ...full, readStrategy: 'full-for-lookups' };
      } catch (error) {
        // A refused or fused full read falls back to batched lookups.  So
        // does a 404 or a bare 400 (#374 Fable L5: one request, not two).
        if (!isFigmaRefusal(error) && !isFigmaScopedRequestRejected(error) && !isFigmaSplitTrigger(error, options && options.signal)) throw error;
        // Fable F2 / Neon B3: the page itself was sent whole, so this refusal
        // of the WHOLE FILE never sets the page's split hint.
      }
    }
    const imageRefs = Array.isArray(pageSummary.imageRefs) ? pageSummary.imageRefs.slice() : [];
    const seenRefs = new Set(imageRefs);
    const refNames = { ...(pageSummary.refNames || {}) };
    const asked = new Set();
    let lookupFailure = null;
    // #374 Fable M1: an id Figma rejects is absent only while other /nodes
    // requests of this read succeed.
    const answers = { succeeded: options && options.nodesAnswered === true, rejected: 0 };
    const lookupOptions = { ...options, lookupAnswers: answers };
    // Fix round 1 (Neon B2): the ids whose batches were answered, so a split
    // pass keeps that progress when the lookups stop part way.
    const answered = new Set();
    for (let round = 0; round < FIGMA_LOOKUP_MAX_ROUNDS && missing.size > 0 && !lookupFailure; round++) {
      const ids = [...missing].filter(id => !asked.has(id) && !remote.has(id));
      missing = new Set();
      for (const id of ids) asked.add(id);
      for (const batch of figmaLookupBatches(ids, figmaIdsUrlFixedLength(`/files/${fileKey}/nodes?ids=`))) {
        const answer = await this._lookupFigmaNodes(fileKey, token, batch, apiBudget, lookupOptions);
        if (answer.failure) {
          lookupFailure = answer.failure;
          break;
        }
        for (const id of batch) answered.add(id);
        for (const ref of answer.imageRefs) {
          if (seenRefs.has(ref)) continue;
          seenRefs.add(ref);
          imageRefs.push(ref);
          if (!refNames[ref] && answer.refNames && answer.refNames[ref]) refNames[ref] = answer.refNames[ref];
        }
        for (const id of answer.remoteIds) remote.add(id);
        for (const id of answer.missingNodeIds) {
          if (!asked.has(id) && !remote.has(id)) missing.add(id);
        }
      }
    }
    for (const id of [...missing]) if (asked.has(id) || remote.has(id)) missing.delete(id);
    if (!lookupFailure && missing.size > 0) lookupFailure = { reason: 'incomplete', retryAfterMs: null };
    if (!lookupFailure && answers.rejected > 0 && !answers.succeeded) lookupFailure = { reason: 'lookups-refused', retryAfterMs: null };
    return {
      ...pageSummary,
      imageRefs,
      refNames,
      lookedUpIdCount: asked.size,
      ...(lookupFailure ? {
        lookupFailure,
        // An id counts as answered only while some /nodes request of this
        // read succeeded (#374 Fable M1).
        lookupAnsweredIds: answers.succeeded ? [...answered] : [],
        lookupPendingIds: [...new Set([...asked, ...missing])].filter(id => !answered.has(id) && !remote.has(id)),
        lookupRemoteIds: [...remote],
      } : {}),
    };
  }

  /**
   * One /files/{key}/nodes?ids= batch, streamed through the reader.  A batch
   * Figma rejects (404, or 400 without keywords) is halved; a single id it
   * still rejects is absent.
   * @private
   */
  async _lookupFigmaNodes(fileKey, token, ids, apiBudget, options = {}) {
    const endpoint = `/files/${fileKey}/nodes?ids=${ids.map(id => encodeURIComponent(id)).join(',')}`;
    const answers = options && options.lookupAnswers ? options.lookupAnswers : null;
    // A split pass spends its request cap on lookups too: the request meter
    // in _streamFigmaSummary stops one at the cap (a failure, below).
    try {
      const summary = await this._streamFigmaSummary(endpoint, token, { envelope: 'nodes', lookupIds: ids }, apiBudget, options);
      if (answers) answers.succeeded = true;
      return {
        imageRefs: Array.isArray(summary.imageRefs) ? summary.imageRefs : [],
        refNames: summary.refNames || {},
        remoteIds: Array.isArray(summary.remoteIds) ? summary.remoteIds : [],
        missingNodeIds: Array.isArray(summary.missingNodeIds) ? summary.missingNodeIds : [],
      };
    } catch (error) {
      if (isFigmaScopedRequestRejected(error)) {
        if (ids.length === 1) {
          if (answers) answers.rejected += 1;
          return { imageRefs: [], refNames: {}, remoteIds: [], missingNodeIds: [] };
        }
        const middle = Math.ceil(ids.length / 2);
        const first = await this._lookupFigmaNodes(fileKey, token, ids.slice(0, middle), apiBudget, options);
        if (first.failure) return first;
        const second = await this._lookupFigmaNodes(fileKey, token, ids.slice(middle), apiBudget, options);
        if (second.failure) return second;
        const refNames = { ...second.refNames, ...first.refNames };
        return {
          imageRefs: [...first.imageRefs, ...second.imageRefs.filter(ref => !first.imageRefs.includes(ref))],
          refNames,
          remoteIds: [...first.remoteIds, ...second.remoteIds],
          missingNodeIds: [...first.missingNodeIds, ...second.missingNodeIds],
        };
      }
      return {
        failure: {
          reason: classifyFigmaParserFailure(error),
          retryAfterMs: getFigmaParserRetryAfterMs(error),
        },
      };
    }
  }

  /**
   * Entire File with splitting (PR-6): the whole read first, unless a cursor
   * of this version or the split hint says to read in parts (or, for a file
   * not known to be open, to send nothing).  A whole read Figma refuses as
   * too big continues as a split pass in the same call only for an open
   * file, or after the user's go-ahead.
   * @private
   */
  async _readEntireFileSummary(fileKey, token, scopeEntry, apiBudget, options = {}) {
    const split = options.split;
    const target = { scopeMode: 'entire-file', warning: typeof (scopeEntry && scopeEntry.warning) === 'string' ? scopeEntry.warning : null };
    const plan = split.planFor(target);
    if (plan === 'hold') throw split.holdError(target);
    if (plan === 'pass') return this._runFigmaSplitPass(fileKey, token, target, apiBudget, options);
    try {
      const summary = await this._readFigmaDocumentSummary(fileKey, token, scopeEntry, apiBudget, options);
      split.noteWholeRead(null);
      split.save(null);
      return summary;
    } catch (error) {
      if (!isFigmaSplitTrigger(error, options.signal)) throw error;
      split.noteWholeRead(error);
      if (!split.passAfterRefusal(error)) throw split.refusalError(target, error);
      return this._runFigmaSplitPass(fileKey, token, target, apiBudget, options);
    }
  }

  /**
   * One split pass (PR-6): the cursor's work queue, front first, in document
   * order.  A refused part is replaced, in place, by its parts, so results
   * are merged in document order.  The pass stops at the request cap, at a
   * rate limit or failure (the cursor keeps the rest), and checks the change
   * token again at the end (unpinned reads, §5.1).
   * Returns a document summary, or throws a safe error (INCOMPLETE).
   * @private
   */
  async _runFigmaSplitPass(fileKey, token, target, apiBudget, options = {}) {
    const split = options.split;
    const signal = options && options.signal ? options.signal : null;
    // Every request of the pass goes through the split context's meter.
    const streamOptions = { signal, onProgress: options && options.onProgress, split };
    split.inPass = true;
    if (split.cap <= 0) throw split.holdError(target);
    if (!split.token) {
      throw figmaSplitError('incomplete', 'Crate could not read this Figma file in parts: no version to check it against.');
    }
    const cursor = split.cursorFor(target);
    if (!cursor) {
      throw figmaSplitError('file-changed', 'The Figma file changed during the scan.');
    }
    const acc = cursor.acc;
    const refSet = new Set(acc.refs);
    const nodeSet = new Set(acc.nodes);
    const missingSet = new Set(acc.missing);
    const definedSet = new Set(acc.defined);
    const remoteSet = new Set(acc.remote);
    const addAll = (list, set, values) => {
      for (const value of values || []) {
        if (typeof value !== 'string' || set.has(value)) continue;
        set.add(value);
        list.push(value);
      }
    };
    const addNames = (names, values) => {
      if (!values || typeof values !== 'object') return;
      for (const [id, name] of Object.entries(values)) {
        if (!Object.prototype.hasOwnProperty.call(names, id) && typeof name === 'string') {
          Object.defineProperty(names, id, { value: name, writable: true, enumerable: true, configurable: true });
        }
      }
    };
    const merge = (summary) => {
      addAll(acc.refs, refSet, summary.imageRefs);
      addNames(acc.refNames, summary.refNames);
      addAll(acc.nodes, nodeSet, summary.imageNodeIds);
      addNames(acc.nodeNames, summary.nodeNames);
      if (target.scopeMode === 'current-page') {
        addAll(acc.missing, missingSet, summary.missingNodeIds || summary.referencedIds);
        addAll(acc.defined, definedSet, summary.definedIds);
        addAll(acc.remote, remoteSet, summary.remoteIds);
        if (summary.containsNode === true) acc.containsNode = true;
      }
      if (refSet.size > FIGMA_SPLIT_MAX_CURSOR_ITEMS / 3 || nodeSet.size > FIGMA_SPLIT_MAX_CURSOR_ITEMS / 3) {
        throw figmaSplitError('too-large', 'This Figma file has more images than Crate can read.');
      }
    };
    // The file changed under the pass (a part it listed is gone).
    const restart = (liveToken) => split.restartError(target, cursor, liveToken);
    const pagesFixed = figmaIdsUrlFixedLength(`/files/${fileKey}?ids=`);
    const nodesFixed = figmaIdsUrlFixedLength(`/files/${fileKey}/nodes?ids=`);
    const halves = (item) => {
      const middle = Math.ceil(item.ids.length / 2);
      return [{ ...item, ids: item.ids.slice(0, middle) }, { ...item, ids: item.ids.slice(middle) }];
    };
    // The parts of a listed container (or the pages of a refused file).  A
    // listing exists only because its whole was refused, so a single batch
    // of two or more starts at its halves: the whole set again would repeat
    // the refused request.
    const startAtHalves = (batches) => (
      batches.length === 1 && batches[0].ids.length > 1 ? halves(batches[0]) : batches
    );
    // The parts a refused item becomes, or null when it cannot be split.
    const partsOf = (item) => {
      if (item.t === 'pages') {
        return item.ids.length > 1 ? halves(item) : [{ t: 'list', ids: item.ids, d: 0, page: true }];
      }
      if (item.t === 'nodes') {
        if (item.ids.length > 1) return halves(item);
        return item.d < FIGMA_SPLIT_MAX_DEPTH ? [{ t: 'list', ids: item.ids, d: item.d + 1 }] : null;
      }
      return null;
    };
    split.save(cursor);
    let nodesAnswered = false;
    while (cursor.queue.length > 0) {
      if (signal && signal.aborted) {
        throw safeFigmaParserError(figmaApiFailureMessage(`/files/${fileKey}`), { reason: 'timeout', endpointCategory: 'file' });
      }
      const item = cursor.queue[0];
      if (item.t === 'lookups') {
        const lookedUp = await this._resolveSplitLookups(fileKey, token, cursor, target, apiBudget, options, nodesAnswered);
        if (lookedUp.lookupFailure) {
          // Neon B2: keep what was answered (the next pass asks only the
          // rest), then end the pass INCOMPLETE with the split's own answer.
          addAll(acc.refs, refSet, lookedUp.imageRefs);
          addNames(acc.refNames, lookedUp.refNames);
          addAll(acc.defined, definedSet, lookedUp.lookupAnsweredIds);
          addAll(acc.missing, missingSet, lookedUp.lookupPendingIds);
          addAll(acc.remote, remoteSet, lookedUp.lookupRemoteIds);
          split.save(cursor);
          throw split.lookupError(lookedUp.lookupFailure);
        }
        addAll(acc.refs, refSet, lookedUp.imageRefs);
        addNames(acc.refNames, lookedUp.refNames);
        cursor.queue.shift();
        split.save(cursor);
        continue;
      }
      let summary;
      try {
        if (item.t === 'list-pages') {
          summary = await this._streamFigmaSummary(`/files/${fileKey}?depth=1`, token, { envelope: 'page-list' }, apiBudget, streamOptions);
        } else if (item.t === 'pages') {
          summary = await this._streamFigmaSummary(`/files/${fileKey}?ids=${item.ids.map(id => encodeURIComponent(id)).join(',')}`,
            token, { envelope: 'page-set', ids: item.ids }, apiBudget, streamOptions);
        } else if (item.t === 'list') {
          summary = await this._streamFigmaSummary(`/files/${fileKey}/nodes?ids=${encodeURIComponent(item.ids[0])}&depth=1`,
            token, { envelope: 'container', ids: item.ids, confirmNodeId: target.confirmNodeId || null }, apiBudget, streamOptions);
        } else {
          summary = await this._streamFigmaSummary(`/files/${fileKey}/nodes?ids=${item.ids.map(id => encodeURIComponent(id)).join(',')}`,
            token, { envelope: 'subtrees', ids: item.ids, scopeMode: target.scopeMode, confirmNodeId: target.confirmNodeId || null },
            apiBudget, streamOptions);
        }
      } catch (error) {
        if (!isFigmaSplitTrigger(error, signal)) throw error;
        // Fable L3: a stall is not a size answer: the part is not halved, and
        // the pass stops with its place kept.
        if (isFigmaSplitStall(error)) throw split.policy.mode === 'open' ? error : split.capError();
        const parts = partsOf(item);
        if (!parts) {
          throw figmaSplitError('too-large', 'Figma refused to send one part of this file, even on its own.');
        }
        cursor.queue.splice(0, 1, ...parts);
        split.save(cursor);
        continue;
      }
      if (item.t === 'list-pages') {
        const pageIds = (Array.isArray(summary.pages) ? summary.pages : []).map(page => page && page.id).filter(id => typeof id === 'string');
        // Fable L2: a Figma file always has a page; none is no answer.
        if (pageIds.length === 0) throw figmaSplitError('incomplete', 'Figma listed no pages for this file.');
        const batches = startAtHalves(figmaLookupBatches(pageIds, pagesFixed).map(ids => ({ t: 'pages', ids, d: 0 })));
        cursor.queue.splice(0, 1, ...batches);
      } else if (item.t === 'pages' || item.t === 'nodes') {
        if (Array.isArray(summary.absentIds) && summary.absentIds.length > 0) throw restart(null);
        if (item.t === 'nodes') nodesAnswered = true;
        merge(summary);
        cursor.queue.shift();
      } else {
        if (!summary.found) {
          // The page itself: not found is today's answer for a page link.
          if (item.page && target.scopeMode === 'current-page') {
            split.save(null);
            return this._splitPageNotFound(target);
          }
          throw restart(null);
        }
        if (item.page && target.scopeMode === 'current-page' && summary.type !== 'CANVAS') {
          split.save(null);
          return this._splitPageNotFound(target);
        }
        if (!summary.ownFieldsPresent) {
          throw figmaSplitError('incomplete', 'Figma did not return all of one frame\'s own fields.');
        }
        nodesAnswered = true;
        if (item.page) cursor.pageName = typeof summary.name === 'string' ? summary.name : cursor.pageName;
        merge(summary);
        const children = startAtHalves(figmaLookupBatches(Array.isArray(summary.childIds) ? summary.childIds : [], nodesFixed)
          .map(ids => ({ t: 'nodes', ids, d: item.d })));
        cursor.queue.splice(0, 1, ...children);
      }
      acc.parts += 1;
      // Current Page: component references not defined on the page are
      // looked up once every part is read (§5.3).
      if (cursor.queue.length === 0 && target.scopeMode === 'current-page' &&
          acc.missing.some(id => !definedSet.has(id) && !remoteSet.has(id))) {
        cursor.queue.push({ t: 'lookups', ids: [], d: 0 });
      }
      split.save(cursor);
    }
    // Every part is read: the version must still be the one the pass began
    // with.  A failed check is retried by the next pass, alone.
    cursor.needsRecheck = true;
    split.save(cursor);
    // Neon M3: the re-check gets its own short budget, as every follow-up
    // request does; a long (or paced) pass has spent the read's 120 s.
    const live = await this._rereadFigmaChangeToken(fileKey, token, cursor.token.source, createFigmaFollowUpBudget(apiBudget), signal, split);
    if (!figmaChangeTokensEqual(live, cursor.token)) throw restart(live);
    split.save(null);
    return this._splitPassSummary(cursor, target, null);
  }

  // The document summary of a finished pass (or one whose lookups failed).
  _splitPassSummary(cursor, target, lookupFailure) {
    const acc = cursor.acc;
    const isCurrentPage = target.scopeMode === 'current-page';
    const refNames = {};
    for (const ref of acc.refs) {
      Object.defineProperty(refNames, ref, {
        value: acc.refNames && Object.prototype.hasOwnProperty.call(acc.refNames, ref) ? acc.refNames[ref] : ref,
        writable: true, enumerable: true, configurable: true,
      });
    }
    const nodeNames = {};
    for (const id of acc.nodes) {
      Object.defineProperty(nodeNames, id, {
        value: acc.nodeNames && Object.prototype.hasOwnProperty.call(acc.nodeNames, id) ? acc.nodeNames[id] : id,
        writable: true, enumerable: true, configurable: true,
      });
    }
    return {
      scope: {
        scopeMode: target.scopeMode,
        lockStatus: isCurrentPage ? 'locked' : 'entire-file',
        lockedPageId: isCurrentPage ? cursor.pageId : null,
        lockedPageName: isCurrentPage ? cursor.pageName : null,
        warning: target.warning || null,
        statusReason: null,
      },
      version: null,
      imageRefs: acc.refs.slice(),
      refNames,
      imageNodeIds: acc.nodes.slice(),
      nodeNames,
      missingNodeIds: [],
      remoteIds: acc.remote.slice(),
      requestedNodeIsPage: !!(target.confirmNodeId && target.confirmNodeId === cursor.pageId),
      nodeOnPage: target.confirmNodeId ? (acc.containsNode || target.confirmNodeId === cursor.pageId) : null,
      readStrategy: 'split',
      splitParts: acc.parts,
      ...(lookupFailure ? { lookupFailure } : {}),
    };
  }

  // A page link whose page is not there: today's not-found answer.
  _splitPageNotFound(target) {
    const scope = this._resolveScopeRoot(null, {
      scopeMode: 'current-page',
      requestedPageId: target.pageId,
      requestedNodeId: null,
      warning: target.warning || null,
    });
    delete scope.rootNode;
    return { scope, version: null, imageRefs: [], refNames: {}, imageNodeIds: [], nodeNames: {}, missingNodeIds: [], remoteIds: [], readStrategy: 'split' };
  }

  // §5.3 lookups for a split Current Page pass, inside its request cap.
  async _resolveSplitLookups(fileKey, token, cursor, target, apiBudget, options, nodesAnswered) {
    const defined = new Set(cursor.acc.defined);
    const remote = new Set(cursor.acc.remote);
    const pageSummary = {
      scope: { scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: cursor.pageId, lockedPageName: cursor.pageName },
      imageRefs: cursor.acc.refs.slice(),
      refNames: { ...(cursor.acc.refNames || {}) },
      missingNodeIds: cursor.acc.missing.filter(id => !defined.has(id) && !remote.has(id)),
      remoteIds: cursor.acc.remote.slice(),
    };
    return this._resolveComponentLookups(fileKey, token, pageSummary, { warning: target.warning || null }, apiBudget, {
      ...options,
      splitMode: true,
      nodesAnswered,
    });
  }

  /**
   * The change token again, from the SAME source the scan used (§5.1).
   * @private
   */
  async _rereadFigmaChangeToken(fileKey, token, source, apiBudget, signal = null, split = null) {
    const requestOptions = signal ? { signal } : {};
    if (source === 'meta') {
      // Neon M2: not sent under an active Retry-After either (Tier 3, not counted).
      if (split) split.checkStop();
      const data = await this._fetchAPI(`/files/${fileKey}/meta`, token, apiBudget, requestOptions);
      const file = data && typeof data.file === 'object' && data.file ? data.file : {};
      return normalizeFigmaChangeToken({ source: 'meta', version: file.version, touchedAt: file.last_touched_at });
    }
    // The `?depth=1` source is Tier 1: inside the pass's cap.
    if (split) await split.beforeRequest(signal);
    const data = await this._fetchAPI(`/files/${fileKey}?depth=1`, token, apiBudget, requestOptions);
    return normalizeFigmaChangeToken({ source: 'depth1', version: data && data.version, touchedAt: data && data.lastModified });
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
      const data = await this._fetchAPI(endpoint, token, apiBudget);
      const reader = startFigmaReader(scopeEntry, { signal });
      try {
        await reader.write(Buffer.from(JSON.stringify(data), 'utf8'));
        return await reader.end();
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
    const split = options && options.split && typeof options.split.beforeRequest === 'function' ? options.split : null;
    const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;
    assertFigmaScanNotRateLimited(apiBudget, endpoint);
    // The document stream has no whole-scan deadline: only its per-request
    // limits (first byte, stall, the decoded fuse) and the reader's own
    // waits bound it.  A caller may still pass an explicit deadline.
    const deadlineAt = options && Number.isSafeInteger(options.deadlineAt) ? options.deadlineAt : null;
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
      // PR-6: every attempt (a retry too) is one Tier 1 request of the read.
      if (split) await split.beforeRequest(signal);
      const reader = startFigmaReader(scopeEntry, { deadlineAt, signal });
      try {
        const { response, errorBody } = await fetchStreamWithLimits({
          fetchImpl: fetch,
          url: `${FIGMA_API_BASE}${endpoint}`,
          headers: { 'X-Figma-Token': token },
          signal: signal || undefined,
          firstByteTimeoutMs: (this.streamLimits || FIGMA_STREAM_LIMITS).firstByteTimeoutMs,
          stallTimeoutMs: (this.streamLimits || FIGMA_STREAM_LIMITS).stallTimeoutMs,
          maxDecodedBytes: (this.streamLimits || FIGMA_STREAM_LIMITS).maxDecodedBytes,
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
        return await reader.end();
      } catch (error) {
        reader.abort();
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
          // A stall or a dropped connection is retried once; it never counts
          // as "too large".
          if ((error.reason === 'timeout' || error.reason === 'request-failed') && !error.aborted) {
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

    // PR-6: what this read knows about splitting (from main), and what it
    // learned (back to main, which keeps and stores it).
    const split = createFigmaSplitContext(options && options.splitInput, { changeToken: options && options.changeToken });
    const withSplitState = (result) => {
      if (split) {
        Object.defineProperty(result, 'splitState', { value: split.output(), enumerable: true, configurable: true, writable: true });
      }
      return result;
    };
    try {
      // Stream the file through the reader; only its summary comes back.
      // Current Page reads only its page (PR-3b-3), with component lookups.
      const signal = options && options.signal ? options.signal : null;
      const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;
      const documentSummary = await this._readScopedDocumentSummary(fileKey, token, scopeEntry, apiBudget, { signal, onProgress, split });
      const result = await this._extractAssetsFromSummary(fileKey, documentSummary, apiBudget, token, signal,
        split ? () => split.checkStop() : null);
      // The summary goes back to the caller (main keeps it for reuse); it is
      // never part of a scan result.
      if (result.scope && result.scope.fileFetchStatus === 'success' && !documentSummary.lookupFailure) {
        Object.defineProperty(result, 'documentSummary', { value: documentSummary, enumerable: true, configurable: true, writable: true });
      }
      return withSplitState(result);
    } catch (e) {
      console.error('[crate][figma] extractAssetsFromFileKey error:', redactFigmaParserText(e.message));
      return withSplitState(this._figmaFileReadFailureResult(scopeEntry, e));
    }
  }

  // The step after a document read: the image map (or the render fallback)
  // for the refs in a document summary.  Also run alone on a kept summary
  // when a package scan reuses a completed read (D3).
  async _extractAssetsFromSummary(fileKey, documentSummary, apiBudget, token, signal = null, beforeTier1 = null) {
    const followUpBudget = createFigmaFollowUpBudget(apiBudget);
    const requestOptions = signal ? { signal } : {};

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
      try {
        const imageMapData = await this._fetchAPI(`/files/${fileKey}/images`, token, followUpBudget, requestOptions);
        const imageMap = (imageMapData && imageMapData.meta && imageMapData.meta.images)
          || imageMapData.images
          || {};

        const resolvedImageRefs = [];
        for (const imageRef of imageRefs) {
          const url = imageMap[imageRef];
          if (!url) continue;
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
          assets.push({
            url,
            nodeId: imageRef,
            name: this.buildFigmaAssetName(refNames[imageRef] || imageRef, `${fileKey}\0${imageRef}`),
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
        if (resolvedImageRefs.length < imageRefs.size) {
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

    if (assets.length > 0) {
      const dedupedAssets = this.deduplicateFigmaAssets(assets);
      console.log(
        `[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: image-fill pipeline counts ` +
        `resolved=${assets.length} deduped=${dedupedAssets.length} passed_to_ingestion=${dedupedAssets.length}`
      );
      console.log(`[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: fallback rendered-node path used=no`);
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

    // Fallback path: node render exports (legacy behavior)
    const imageNodeIds = Array.isArray(documentSummary.imageNodeIds) ? documentSummary.imageNodeIds.slice() : [];
    const nodeNames = documentSummary.nodeNames && typeof documentSummary.nodeNames === 'object'
      ? documentSummary.nodeNames
      : {};
    if (imageNodeIds.length === 0) {
      // A failed or partial image map is not "no exportable assets".
      if (scope.scopeMode === 'current-page' && !assetFetchFailed) {
        scope.statusReason = FIGMA_SCOPE_REASONS.ZERO_IMAGE_REFS;
        scope.warning = scope.warning || currentPageScopeWarning(scope.statusReason);
        warnings.push(redactFigmaParserText(scope.warning));
      }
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
          assetFetchStatus: assetFetchFailed ? 'failed' : 'success',
          assetFetchFailureReason: assetFetchFailed ? (assetFetchFailureReason || 'incomplete') : null,
          retryAfterMs
        }
      });
    }

    console.log(`[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: fallback rendered-node path used=yes`);

    // Request image exports (batch, max 500 per request)
    const batches = this._chunkArray(imageNodeIds, 500);

    for (const batch of batches) {
      try {
        // Structural round (Astra r4 H3): a render is a Tier 1 request; an
        // account wait recorded since this read began stops it.
        if (typeof beforeTier1 === 'function') beforeTier1();
        const imagesData = await this._fetchAPI(
          `/images/${fileKey}?ids=${batch.join(',')}&format=png&scale=2`,
          token,
          followUpBudget,
          requestOptions
        );

        const resolvedBatchNodeIds = new Set();
        if (imagesData.images) {
          for (const [nodeId, url] of Object.entries(imagesData.images)) {
            if (url) {
              resolvedBatchNodeIds.add(nodeId);
              assets.push({
                url,
                nodeId,
                name: this.buildFigmaAssetName(nodeNames[nodeId] || nodeId, `${fileKey}\0${nodeId}`),
                format: 'png',
                fileKey,
                figmaFileKey: fileKey,
                figmaAssetKey: nodeId,
                figmaPageId: scope.lockedPageId,
                figmaPageName: scope.lockedPageName,
                source: 'figma-auto'
              });
            }
          }
        }
        if (resolvedBatchNodeIds.size < batch.length) {
          assetFetchFailed = true;
          assetFetchFailureReason = assetFetchFailureReason || 'incomplete';
          errors.push('Rendered asset recovery did not return every tracked Figma asset.');
        }
      } catch (err) {
        assetFetchFailed = true;
        assetFetchFailureReason = assetFetchFailureReason || classifyFigmaParserFailure(err);
        retryAfterMs = Math.max(retryAfterMs || 0, getFigmaParserRetryAfterMs(err) || 0) || null;
        errors.push(`Batch image export failed for a tracked Figma file: ${redactFigmaParserText(err.message)}`);
        if (retryAfterMs || isFigmaScanRateLimited(followUpBudget)) break;
      }
    }

    const dedupedFallbackAssets = this.deduplicateFigmaAssets(assets);
    console.log(
      `[crate][figma] extractAssetsFromFileKey identifierPresent=${!!fileKey}: fallback pipeline counts ` +
      `resolved=${assets.length} deduped=${dedupedFallbackAssets.length} passed_to_ingestion=${dedupedFallbackAssets.length}`
    );
    return this._figmaExtractionResult({
      assets: dedupedFallbackAssets,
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
        retryAfterMs
      }
    });
  }

  /**
   * PR-4: fresh signed URLs for assets whose CDN URL expired (403 or 410).
   * Image refs come from the image map (one request per file); render
   * fallback nodes from /images/{key} (batches of 500).  Returns
   * { [fileKey]: { refs: { ref: url }, nodes: { id: url } } }; a request that
   * fails leaves its assets out.  URLs stay in memory.
   */
  async refreshFigmaAssetUrls(assets, token, { signal = null } = {}) {
    const byFile = new Map();
    for (const asset of Array.isArray(assets) ? assets : []) {
      if (!asset) continue;
      const fileKey = typeof asset.figmaFileKey === 'string' && asset.figmaFileKey ? asset.figmaFileKey : asset.fileKey;
      if (typeof fileKey !== 'string' || !fileKey) continue;
      const entry = byFile.get(fileKey) || { refs: new Set(), nodes: new Set() };
      if (typeof asset.imageRef === 'string' && asset.imageRef) entry.refs.add(asset.imageRef);
      else if (typeof asset.nodeId === 'string' && asset.nodeId) entry.nodes.add(asset.nodeId);
      byFile.set(fileKey, entry);
    }
    const requestOptions = signal ? { signal } : {};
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
        }
      }
      for (const batch of this._chunkArray([...wanted.nodes], 500)) {
        try {
          const data = await this._fetchAPI(`/images/${fileKey}?ids=${batch.join(',')}&format=png&scale=2`, token, budget, requestOptions);
          const images = (data && data.images) || {};
          for (const id of batch) if (typeof images[id] === 'string' && images[id]) fresh.nodes[id] = images[id];
        } catch (error) {
          if (isFigmaRefreshRejection(error)) throw error;
          break;
        }
      }
      result[fileKey] = fresh;
    }
    return result;
  }

  // D3: the image map and render step on a summary kept from a completed
  // read of the same version.  Any failure leaves the file INCOMPLETE.
  async _extractAssetsFromKeptSummary(fileKey, scopeEntry, summary, token, signal = null, apiBudget = null) {
    const readBudget = createByteBudget(
      FIGMA_NETWORK_LIMITS.apiOperationBytes,
      FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
    );
    let result;
    try {
      result = await this._extractAssetsFromSummary(fileKey, structuredClone(summary), readBudget, token, signal);
      delete result.documentSummary;
    } catch (error) {
      result = this._figmaFileReadFailureResult(scopeEntry, error);
    }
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
    const splitInput = scopeEntry && scopeEntry.split && typeof scopeEntry.split === 'object' ? scopeEntry.split : null;
    if (typeof options.readFile !== 'function') {
      return this.extractAssetsFromFileKey(fileKey, scopeEntry, apiBudget, { token, signal: options.signal || null, splitInput, changeToken });
    }
    const endpoint = `/files/${fileKey}`;
    const run = async (signal, onProgress = null) => {
      const readBudget = createByteBudget(
        FIGMA_NETWORK_LIMITS.apiOperationBytes,
        FIGMA_NETWORK_LIMITS.apiOperationTimeoutMs
      );
      const extractResult = await this.extractAssetsFromFileKey(fileKey, scopeEntry, readBudget, { token, signal, onProgress, splitInput, changeToken });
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

    const teamIds = options.teamIds || [];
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
      noDepthFallback: options.noDepthFallback === true,
      cappedHoldKeys: new Set(scopeEntries
        .filter(entry => entry && typeof entry.key === 'string' && isFigmaSplitCappedHold(entry.split))
        .map(entry => entry.key.trim())),
      // Structural round (Astra r4 H3): each file's live wait, asked before
      // its Tier 1 version check.
      tier1Gates: new Map(scopeEntries
        .filter(entry => entry && typeof entry.key === 'string' && entry.split && typeof entry.split.gate === 'function')
        .map(entry => [entry.key.trim(), figmaSplitStopCheck(entry.split)])),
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
    result.rateLimitType = getFigmaScanRateLimitType(apiBudget);

    // When every tracked file refused both version requests (403/404), ask
    // /me once whether the token itself was rejected, as scans did before.
    const trackedMetadataFailures = metadataDiagnostics.filter(diagnostic => diagnostic && diagnostic.metadataStatus === 'failed');
    if (
      fileKeys.length > 0 &&
      trackedMetadataFailures.length === metadataDiagnostics.length &&
      trackedMetadataFailures.length > 0 &&
      trackedMetadataFailures.every(diagnostic => diagnostic.metadataFailureReason === 'access-denied')
    ) {
      const tokenCheck = await this.verifyToken(apiBudget, { signal: options.signal || null });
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
        const decision = typeof options.decideFileRead === 'function'
          ? options.decideFileRead({
            fileKey: file.key,
            primaryKey: scopeEntry && typeof scopeEntry.primaryKey === 'string' ? scopeEntry.primaryKey : null,
            scopeEntry,
            changeToken: normalizeFigmaChangeToken(file.changeToken),
            allChangeTokens,
            metaUnavailable: file.metaUnavailable === true
          })
          : null;
        if (decision && decision.omit === true) continue;
        if (decision && decision.scopeEntry && typeof decision.scopeEntry === 'object') {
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
          continue;
        }
        const readStartedAt = Date.now();
        // D3 (PR-3b-3): a completed read of this exact version, kept by main,
        // is reused: only the image map and render step runs again.
        const reuseSummary = decision && decision.reuseSummary && typeof decision.reuseSummary === 'object'
          ? decision.reuseSummary
          : null;
        const extractResult = reuseSummary
          ? await this._extractAssetsFromKeptSummary(file.key, scopeEntry, reuseSummary, token, options.signal || null, apiBudget)
          : await this._readTrackedFileForScan(file.key, scopeEntry, apiBudget, token, options, normalizeFigmaChangeToken(file.changeToken));
        const readDurationMs = Math.max(0, Date.now() - readStartedAt);
        // PR-6: the split state goes back to main (to keep and store), never
        // into the scope entries.
        if (extractResult.splitState) {
          if (!result.splitStates) result.splitStates = {};
          result.splitStates[file.key] = extractResult.splitState;
          delete extractResult.splitState;
        }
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
            readDecision: reuseSummary ? 'reused' : 'read',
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
            readDecision: reuseSummary ? 'reused' : 'read',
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

module.exports = {
  FigmaParser,
  parseFigmaRetryAfterMs,
  configureFigmaStreamReaderLauncher,
  normalizeFigmaSplitCursor,
  figmaSplitCursorForStorage,
  isFigmaSplitCappedHold,
  FIGMA_SPLIT_CAPS,
  FIGMA_SPLIT_COPY,
  FIGMA_SPLIT_HINT_REPROBE_MS,
  FIGMA_SPLIT_CAUTIOUS_REPROBE_MS,
  FIGMA_LINK_CHECK_LIMITS,
};
