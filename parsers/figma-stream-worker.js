'use strict';

// Streaming reader for Figma file documents.
//
// The main process owns the network and the token.  It forwards the
// document's bytes here as copied chunks.  This reader tokenizes them
// byte by byte and keeps only a slim copy of the node tree: exactly the
// fields Crate's existing walks read (figma.js _resolveScopeRoot,
// _findImageFillRefs, _findScopedImageFillRefs, _findImageNodes).  Every
// other value, including uncollected strings, is skipped without being
// buffered.  When the document ends, the same walk functions run on the
// slim copy, so the summary matches a full JSON.parse walk by construction.
//
// The process entry point (Electron utilityProcess or child_process.fork)
// is at the bottom.  createFigmaDocumentReader is the in-process API.

const tree = require('./figma-tree-walk');

const FIGMA_READER_LIMITS = Object.freeze({
  maxDepth: 1024,
  maxKeptStringBytes: 1024 * 1024,
  // Bounds on everything the slim copy keeps, so a pathological document is
  // refused as too-large before the reader can run out of memory.
  maxTotalKeptStringBytes: 256 * 1024 * 1024,
  // An ordinary node keeps about 5 entries, so the node cap is met first.
  maxKeptEntries: 15_000_000,
  maxNodes: 3_000_000,
  maxImageRefs: 500_000,
  maxImageNodes: 1_000_000,
});

class FigmaReaderError extends Error {
  constructor(reason) {
    super(`Figma document reader stopped (${reason}).`);
    this.name = 'FigmaReaderError';
    this.reason = reason;
    this._crateFigmaReaderSafe = true;
  }
}

// Value roles in the slim document.
const ROLE = Object.freeze({
  SKIP: 0,
  ROOT: 1,
  NODE: 2,
  NODES: 3,
  SCALAR: 4,
  PAINTS: 5,
  PAINT: 6,
  COUNT: 7,
  PROP_MAP: 8,
  PROP: 9,
  PROP_DEF_MAP: 10,
  PROP_DEF: 11,
  // PR-3b-3: the file's components map (for remote ids) and the /nodes
  // envelope (id -> { document, components } | null).
  COMPONENT_MAP: 12,
  COMPONENT: 13,
  NODE_ENTRY_MAP: 14,
  NODE_ENTRY: 15,
});

const ROOT_KEYS = new Map([
  ['document', ROLE.NODE],
  ['name', ROLE.SCALAR],
  ['version', ROLE.SCALAR],
  ['lastModified', ROLE.SCALAR],
  ['components', ROLE.COMPONENT_MAP],
  ['nodes', ROLE.NODE_ENTRY_MAP],
]);
const NODE_KEYS = new Map([
  ['id', ROLE.SCALAR],
  ['type', ROLE.SCALAR],
  ['name', ROLE.SCALAR],
  ['children', ROLE.NODES],
  ['fills', ROLE.PAINTS],
  ['strokes', ROLE.PAINTS],
  ['background', ROLE.PAINTS],
  ['exportSettings', ROLE.COUNT],
  ['componentId', ROLE.SCALAR],
  ['componentProperties', ROLE.PROP_MAP],
  ['componentPropertyDefinitions', ROLE.PROP_DEF_MAP],
]);
const PAINT_KEYS = new Map([['type', ROLE.SCALAR], ['imageRef', ROLE.SCALAR], ['gifRef', ROLE.SCALAR]]);
const PROP_KEYS = new Map([['value', ROLE.SCALAR], ['defaultValue', ROLE.SCALAR]]);
const PROP_DEF_KEYS = new Map([['defaultValue', ROLE.SCALAR]]);
const COMPONENT_KEYS = new Map([['remote', ROLE.SCALAR]]);
const NODE_ENTRY_KEYS = new Map([['document', ROLE.NODE], ['components', ROLE.COMPONENT_MAP]]);
// Maps keyed by document data (ids or property names), and the role of
// their values.
const MAP_VALUE_ROLES = new Map([
  [ROLE.PROP_MAP, ROLE.PROP],
  [ROLE.PROP_DEF_MAP, ROLE.PROP_DEF],
  [ROLE.COMPONENT_MAP, ROLE.COMPONENT],
  [ROLE.NODE_ENTRY_MAP, ROLE.NODE_ENTRY],
]);

function keysForObjectRole(role) {
  switch (role) {
    case ROLE.ROOT: return ROOT_KEYS;
    case ROLE.NODE: return NODE_KEYS;
    case ROLE.PAINT: return PAINT_KEYS;
    case ROLE.PROP: return PROP_KEYS;
    case ROLE.PROP_DEF: return PROP_DEF_KEYS;
    case ROLE.COMPONENT: return COMPONENT_KEYS;
    case ROLE.NODE_ENTRY: return NODE_ENTRY_KEYS;
    default: return null;
  }
}

// Tokenizer states.
const S = Object.freeze({
  VALUE: 0,
  OBJECT_FIRST_KEY: 1,
  OBJECT_KEY: 2,
  COLON: 3,
  OBJECT_NEXT: 4,
  ARRAY_FIRST_VALUE: 5,
  ARRAY_NEXT: 6,
  STRING: 7,
  STRING_ESCAPE: 8,
  STRING_UNICODE: 9,
  NUMBER: 10,
  LITERAL: 11,
  DONE: 12,
});

const CHAR = Object.freeze({
  QUOTE: 0x22, BACKSLASH: 0x5c, OPEN_BRACE: 0x7b, CLOSE_BRACE: 0x7d, OPEN_BRACKET: 0x5b,
  CLOSE_BRACKET: 0x5d, COLON: 0x3a, COMMA: 0x2c, MINUS: 0x2d, SPACE: 0x20, TAB: 0x09,
  LF: 0x0a, CR: 0x0d,
});

function isWhitespace(byte) {
  return byte === CHAR.SPACE || byte === CHAR.LF || byte === CHAR.CR || byte === CHAR.TAB;
}

function isNumberByte(byte) {
  return (byte >= 0x30 && byte <= 0x39) || byte === CHAR.MINUS || byte === 0x2b || byte === 0x2e ||
    byte === 0x65 || byte === 0x45;
}

function isHexByte(byte) {
  return (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);
}

const ESCAPE_BYTES = new Set([0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74]);

// One scratch buffer per tokenizer. Even one-byte chunks and dense escapes
// use bounded space, and no source buffer survives write().
class ByteCollector {
  constructor(limit) {
    this.limit = limit;
    this.buffer = Buffer.alloc(128);
    this.length = 0;
  }

  reserve(count) {
    const size = this.length + count;
    if (size > this.limit) throw new FigmaReaderError('too-large');
    if (size > this.buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(size, this.buffer.length * 2)));
      this.buffer.copy(next, 0, 0, this.length);
      this.buffer = next;
    }
  }

  push(buffer, start, end) {
    this.reserve(end - start);
    buffer.copy(this.buffer, this.length, start, end);
    this.length += end - start;
  }

  pushByte(byte) {
    this.reserve(1);
    this.buffer[this.length++] = byte;
  }

  text() {
    return this.buffer.toString('utf8', 0, this.length);
  }
}

// `locateNodeId` (optional): watch for the page that encloses this node while
// the document streams in, so a link check can stop reading early.  See
// observeLocateField for the exact rule.
function createFigmaDocumentTokenizer(limits = FIGMA_READER_LIMITS, { locateNodeId = null } = {}) {
  const stack = [];
  // Early locate result: { pageId, pageName } once decided, else null.
  let located = null;
  let locateDisabled = typeof locateNodeId !== 'string' || locateNodeId.length === 0;
  let state = S.VALUE;
  let root;
  let rootSet = false;
  let nodeCount = 0;
  let keptEntries = 0;
  const keptStringBudget = { used: 0, limit: limits.maxTotalKeptStringBytes };
  const chargeKeptString = (bytes) => {
    keptStringBudget.used += bytes;
    if (keptStringBudget.used > keptStringBudget.limit) throw new FigmaReaderError('too-large');
  };
  const countKept = () => {
    keptEntries += 1;
    if (keptEntries > limits.maxKeptEntries) throw new FigmaReaderError('too-large');
  };
  // string state
  let stringIsKey = false;
  let stringKeep = false;
  const stringCollector = new ByteCollector(limits.maxKeptStringBytes);
  let escaped = false;
  let unicodeRemaining = 0;
  // number / literal state
  const numberLimit = 1024;
  const numberCollector = new ByteCollector(numberLimit);
  let numberKeep = false;
  let literalText = '';
  let literalExpected = '';
  let literalKeep = false;
  let bytesSeen = 0;

  const top = () => stack[stack.length - 1];

  function placeValue(value, keep) {
    if (stack.length === 0) {
      if (keep) root = value;
      rootSet = true;
      state = S.DONE;
      return;
    }
    const frame = top();
    if (keep) {
      countKept();
      // Only strings the slim copy actually keeps count against the budget
      // (keys and skipped values are transient).
      if (typeof value === 'string') chargeKeptString(Buffer.byteLength(value));
    }
    if (frame.kind === 'object') {
      if (keep && frame.target && frame.pendingKey !== null) {
        // Names inside the two property maps are document data the slim copy
        // keeps, so they count like kept strings.
        if (MAP_VALUE_ROLES.has(frame.role)) {
          chargeKeptString(Buffer.byteLength(frame.pendingKey));
        }
        // An own data property, as JSON.parse creates, even for "__proto__".
        Object.defineProperty(frame.target, frame.pendingKey, {
          value, writable: true, enumerable: true, configurable: true,
        });
        if (!locateDisabled && !located && frame.role === ROLE.NODE &&
            (frame.pendingKey === 'id' || frame.pendingKey === 'type')) {
          observeLocateField(stack.length - 1);
        }
      }
      frame.pendingKey = null;
      state = S.OBJECT_NEXT;
    } else {
      if (keep && frame.target) {
        if (frame.role === ROLE.COUNT) frame.count += 1;
        else frame.target.push(value);
      } else if (frame.role === ROLE.COUNT) {
        frame.count += 1;
      }
      state = S.ARRAY_NEXT;
    }
  }

  // The role of the value about to start, from its parent frame.
  function roleForNextValue() {
    if (stack.length === 0) return ROLE.ROOT;
    const frame = top();
    if (frame.kind === 'object') return frame.pendingRole;
    switch (frame.role) {
      case ROLE.NODES: return ROLE.NODE;
      case ROLE.PAINTS: return ROLE.PAINT;
      default: return ROLE.SKIP;
    }
  }

  function openContainer(kind) {
    if (stack.length >= limits.maxDepth) throw new FigmaReaderError('too-deep');
    const role = roleForNextValue();
    let target = null;
    let frameRole = ROLE.SKIP;
    if (kind === 'object') {
      if (role === ROLE.ROOT || role === ROLE.NODE || role === ROLE.PAINT || role === ROLE.PROP || role === ROLE.PROP_DEF ||
          role === ROLE.COMPONENT || role === ROLE.NODE_ENTRY) {
        target = {};
        frameRole = role;
        if (role === ROLE.NODE) {
          nodeCount += 1;
          if (nodeCount > limits.maxNodes) throw new FigmaReaderError('too-large');
        }
      } else if (MAP_VALUE_ROLES.has(role)) {
        target = {};
        frameRole = role;
      } else if (role === ROLE.COUNT || role === ROLE.SCALAR || role === ROLE.NODES || role === ROLE.PAINTS) {
        // An object where exportSettings, a scalar field, children or fills
        // belong cannot be attributed: fail closed rather than guess.
        throw new FigmaReaderError('invalid-shape');
      }
    } else if (role === ROLE.NODES || role === ROLE.PAINTS) {
      target = [];
      frameRole = role;
    } else if (role === ROLE.COUNT) {
      target = [];
      frameRole = ROLE.COUNT;
    } else if (role === ROLE.COMPONENT_MAP || role === ROLE.COMPONENT) {
      // The components map only names remote ids; an odd shape there is
      // skipped, never kept.
    } else if (
      role === ROLE.NODE_ENTRY_MAP || role === ROLE.NODE_ENTRY ||
      role === ROLE.NODE || role === ROLE.ROOT || role === ROLE.SCALAR ||
      role === ROLE.PROP_MAP || role === ROLE.PROP_DEF_MAP || role === ROLE.PROP || role === ROLE.PROP_DEF
    ) {
      // An array where a node, a scalar or a property map is expected
      // cannot be attributed.
      throw new FigmaReaderError('invalid-shape');
    }
    stack.push({
      kind,
      role: frameRole,
      target,
      keep: target !== null,
      pendingKey: null,
      pendingRole: ROLE.SKIP,
      count: 0,
      locateDecided: false,
    });
    state = kind === 'object' ? S.OBJECT_FIRST_KEY : S.ARRAY_FIRST_VALUE;
  }

  // Early locate, matching FigmaParser._findEnclosingPage exactly: the walk
  // takes the FIRST node in pre-order whose id matches and that has a CANVAS
  // on its path (itself included), and it never looks inside a matching
  // node.  A match is decided only when its own type and every ancestor's id
  // and type are already known.  Anything that cannot be decided that way
  // turns early locate off, and the end-of-document summary decides instead.
  // Figma never repeats a key inside one object; early locate takes the first
  // id and type it sees (the summary keeps JSON.parse's last-key-wins).
  function observeLocateField(frameIndex) {
    const frame = stack[frameIndex];
    const target = frame.target;
    if (target.id !== locateNodeId || frame.locateDecided) return;
    let page = null;
    for (let i = 0; i < frameIndex; i++) {
      const ancestor = stack[i];
      if (ancestor.role !== ROLE.NODE) continue;
      // Inside an earlier match: the walk never reaches this node.
      if (ancestor.locateDecided) { frame.locateDecided = true; return; }
      const ancestorNode = ancestor.target;
      if (ancestorNode.id === undefined || typeof ancestorNode.type !== 'string' || ancestorNode.id === locateNodeId) {
        locateDisabled = true;
        return;
      }
      if (ancestorNode.type === 'CANVAS') page = ancestorNode;
    }
    // Wait for the node's own type (checked again when it arrives).
    if (typeof target.type !== 'string') return;
    frame.locateDecided = true;
    if (target.type === 'CANVAS') page = target;
    if (page) {
      located = {
        pageId: typeof page.id === 'string' ? page.id : String(page.id),
        pageName: typeof page.name === 'string' ? page.name : null,
      };
    }
  }

  function closeContainer(kind) {
    const frame = stack.pop();
    // A matching node that ends undecided makes early locate unsafe.
    if (!locateDisabled && !located && frame && frame.role === ROLE.NODE && frame.target &&
        frame.target.id === locateNodeId && !frame.locateDecided) {
      locateDisabled = true;
    }
    if (!frame || frame.kind !== kind) throw new FigmaReaderError('invalid-json');
    let value = frame.target;
    if (frame.role === ROLE.COUNT) value = { length: frame.count };
    // The walks only use IMAGE paints; other paints are not kept.  The fills
    // array itself is kept, so "has fills" stays the same.
    if (frame.role === ROLE.PAINT && value && value.type !== 'IMAGE') {
      // A dropped paint gives back what its fields used: their string bytes
      // and their kept entries.
      for (const field of Object.values(value)) {
        if (typeof field === 'string') keptStringBudget.used -= Buffer.byteLength(field);
      }
      keptEntries -= Object.keys(value).length;
      placeValue(null, false);
      return;
    }
    placeValue(value, frame.keep);
  }

  function primitiveKept() {
    const role = roleForNextValue();
    if (role === ROLE.SKIP) return false;
    if (role === ROLE.NODES || role === ROLE.PAINTS) {
      // null is allowed (JSON.parse gives null; the walks skip it); any other
      // primitive where an array is required cannot be attributed.
      return 'array-slot';
    }
    return true;
  }

  function finishPrimitive(value, keep) {
    if (keep === 'array-slot') {
      if (value !== null) throw new FigmaReaderError('invalid-shape');
      placeValue(null, true);
      return;
    }
    placeValue(value, keep === true);
  }

  function beginString(isKey) {
    stringIsKey = isKey;
    if (isKey) {
      const frame = top();
      stringKeep = !!(frame && frame.keep);
    } else {
      const kept = primitiveKept();
      if (kept === 'array-slot') throw new FigmaReaderError('invalid-shape');
      stringKeep = kept === true;
    }
    stringCollector.length = 0;
    escaped = false;
    state = S.STRING;
  }

  function endString() {
    let text = null;
    if (stringKeep) {
      try {
        text = escaped ? JSON.parse(`"${stringCollector.text()}"`) : stringCollector.text();
      } catch (_) {
        throw new FigmaReaderError('invalid-json');
      }
    }
    if (stringIsKey) {
      const frame = top();
      if (frame.keep) {
        frame.pendingKey = text;
        const keys = keysForObjectRole(frame.role);
        if (keys) {
          frame.pendingRole = keys.get(text) || ROLE.SKIP;
        } else if (MAP_VALUE_ROLES.has(frame.role)) {
          frame.pendingRole = MAP_VALUE_ROLES.get(frame.role);
        } else {
          frame.pendingRole = ROLE.SKIP;
        }
        if (frame.pendingRole === ROLE.SKIP) frame.pendingKey = null;
      } else {
        frame.pendingKey = null;
        frame.pendingRole = ROLE.SKIP;
      }
      state = S.COLON;
      return;
    }
    const role = roleForNextValue();
    // Only scalar slots keep primitives; a string in a node, paint or
    // property slot is what JSON.parse would store there too.
    finishPrimitive(text, stringKeep && role !== ROLE.SKIP);
  }

  // Validate layout arrays in place. Only retained numeric values need
  // decimal-to-double conversion. Keep the existing 1024-byte number cap.
  let numberState;
  let numberBytes;
  function numberByte(byte) {
    if (++numberBytes > numberLimit) throw new FigmaReaderError('too-large');
    const digit = byte >= 0x30 && byte <= 0x39;
    const sign = byte === CHAR.MINUS || byte === 0x2b;
    if (numberState === 'start' && byte === CHAR.MINUS) numberState = 'minus';
    else if ((numberState === 'start' || numberState === 'minus') && digit) {
      numberState = byte === 0x30 ? 'zero' : 'integer';
    } else if ((numberState === 'integer' || numberState === 'zero') && byte === 0x2e) numberState = 'dot';
    else if ((numberState === 'dot' || numberState === 'fraction') && digit) numberState = 'fraction';
    else if ((numberState === 'integer' || numberState === 'zero' || numberState === 'fraction') &&
        (byte === 0x65 || byte === 0x45)) numberState = 'exponent';
    else if (numberState === 'exponent' && sign) numberState = 'sign';
    else if ((numberState === 'exponent' || numberState === 'sign' || numberState === 'power') && digit) numberState = 'power';
    else if (numberState !== 'integer' || !digit) throw new FigmaReaderError('invalid-json');
    if (numberKeep) numberCollector.pushByte(byte);
  }

  function finishNumber() {
    if (numberState !== 'zero' && numberState !== 'integer' && numberState !== 'fraction' && numberState !== 'power') {
      throw new FigmaReaderError('invalid-json');
    }
    finishPrimitive(numberKeep ? Number(numberCollector.text()) : null, numberKeep);
  }

  function finishLiteral() {
    if (literalText !== literalExpected) throw new FigmaReaderError('invalid-json');
    const value = literalExpected === 'true' ? true : (literalExpected === 'false' ? false : null);
    finishPrimitive(value, literalKeep);
  }

  function beginValue(byte, chunk, index) {
    if (byte === CHAR.OPEN_BRACE) { openContainer('object'); return index + 1; }
    if (byte === CHAR.OPEN_BRACKET) { openContainer('array'); return index + 1; }
    if (byte === CHAR.QUOTE) { beginString(false); return index + 1; }
    if (byte === CHAR.MINUS || (byte >= 0x30 && byte <= 0x39)) {
      numberKeep = primitiveKept();
      numberState = 'start';
      numberBytes = 0;
      numberCollector.length = 0;
      state = S.NUMBER;
      return index;
    }
    if (byte === 0x74 || byte === 0x66 || byte === 0x6e) {
      literalExpected = byte === 0x74 ? 'true' : (byte === 0x66 ? 'false' : 'null');
      literalText = '';
      literalKeep = primitiveKept();
      state = S.LITERAL;
      return index;
    }
    throw new FigmaReaderError('invalid-json');
  }

  function write(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    bytesSeen += buffer.length;
    let index = 0;
    const length = buffer.length;
    while (index < length) {
      const byte = buffer[index];
      switch (state) {
        case S.STRING: {
          // Preserve the legacy decoder policy. Structural bytes and escapes
          // are validated even in skipped strings. Only retained bytes are
          // decoded (Buffer.toString replaces malformed UTF-8 with U+FFFD).
          let end = index;
          while (end < length) {
            const b = buffer[end];
            if (b === CHAR.QUOTE || b === CHAR.BACKSLASH) break;
            if (b < 0x20) throw new FigmaReaderError('invalid-json');
            end++;
          }
          if (stringKeep) stringCollector.push(buffer, index, end);
          if (end >= length) { index = end; break; }
          if (buffer[end] === CHAR.QUOTE) {
            index = end + 1;
            endString();
          } else {
            escaped = true;
            if (stringKeep) stringCollector.pushByte(CHAR.BACKSLASH);
            index = end + 1;
            state = S.STRING_ESCAPE;
          }
          break;
        }
        case S.STRING_ESCAPE:
          if (byte === 0x75) {
            unicodeRemaining = 4;
            state = S.STRING_UNICODE;
          } else if (ESCAPE_BYTES.has(byte)) {
            state = S.STRING;
          } else {
            throw new FigmaReaderError('invalid-json');
          }
          if (stringKeep) stringCollector.pushByte(byte);
          index++;
          break;
        case S.STRING_UNICODE:
          if (!isHexByte(byte)) throw new FigmaReaderError('invalid-json');
          if (stringKeep) stringCollector.pushByte(byte);
          unicodeRemaining -= 1;
          if (unicodeRemaining === 0) state = S.STRING;
          index++;
          break;
        case S.NUMBER: {
          while (index < length && isNumberByte(buffer[index])) numberByte(buffer[index++]);
          if (index < length) finishNumber();
          break;
        }
        case S.LITERAL:
          if (byte >= 0x61 && byte <= 0x7a) {
            literalText += String.fromCharCode(byte);
            if (literalText.length > 5) throw new FigmaReaderError('invalid-json');
            index++;
          } else {
            finishLiteral();
          }
          break;
        default:
          if (isWhitespace(byte)) { index++; break; }
          switch (state) {
            case S.VALUE:
              index = beginValue(byte, buffer, index);
              break;
            case S.OBJECT_FIRST_KEY:
              if (byte === CHAR.CLOSE_BRACE) { closeContainer('object'); index++; break; }
              if (byte !== CHAR.QUOTE) throw new FigmaReaderError('invalid-json');
              beginString(true);
              index++;
              break;
            case S.OBJECT_KEY:
              if (byte !== CHAR.QUOTE) throw new FigmaReaderError('invalid-json');
              beginString(true);
              index++;
              break;
            case S.COLON:
              if (byte !== CHAR.COLON) throw new FigmaReaderError('invalid-json');
              state = S.VALUE;
              index++;
              break;
            case S.OBJECT_NEXT:
              if (byte === CHAR.COMMA) { state = S.OBJECT_KEY; index++; break; }
              if (byte === CHAR.CLOSE_BRACE) { closeContainer('object'); index++; break; }
              throw new FigmaReaderError('invalid-json');
            case S.ARRAY_FIRST_VALUE:
              if (byte === CHAR.CLOSE_BRACKET) { closeContainer('array'); index++; break; }
              index = beginValue(byte, buffer, index);
              break;
            case S.ARRAY_NEXT:
              if (byte === CHAR.COMMA) { state = S.VALUE; index++; break; }
              if (byte === CHAR.CLOSE_BRACKET) { closeContainer('array'); index++; break; }
              throw new FigmaReaderError('invalid-json');
            case S.DONE:
              throw new FigmaReaderError('invalid-json');
            default:
              throw new FigmaReaderError('invalid-json');
          }
      }
    }
  }

  function end() {
    if (state === S.NUMBER && stack.length === 0) finishNumber();
    if (state === S.LITERAL && stack.length === 0) finishLiteral();
    if (state !== S.DONE || !rootSet || stack.length !== 0) throw new FigmaReaderError('invalid-json');
    if (!root || typeof root !== 'object') throw new FigmaReaderError('invalid-shape');
    return { document: root, nodeCount, bytesSeen };
  }

  return {
    write,
    end,
    get nodeCount() { return nodeCount; },
    get bytesSeen() { return bytesSeen; },
    get located() { return located; },
  };
}

// Collect a bounded summary from the slim document.
function summarizeFigmaDocument(slimRoot, scopeEntry = null, limits = FIGMA_READER_LIMITS) {
  const { FigmaParser } = require('./figma');
  const walker = Object.create(FigmaParser.prototype);
  const document = slimRoot && slimRoot.document;
  if (!document || typeof document !== 'object') throw new FigmaReaderError('invalid-shape');
  const index = scopeEntry?.scopeMode === 'current-page'
    ? tree.indexDocument(document, FigmaParser.normalizeNodeId(scopeEntry.requestedNodeId))
    : null;
  const scope = walker._resolveScopeRoot(document, scopeEntry, index);
  const scopedRoot = scope.rootNode || document;
  const requestedNodeId = scopeEntry && typeof scopeEntry.requestedNodeId === 'string' ? scopeEntry.requestedNodeId : null;
  const summary = {
    scope: {
      scopeMode: scope.scopeMode,
      lockStatus: scope.lockStatus,
      lockedPageId: scope.lockedPageId,
      lockedPageName: scope.lockedPageName,
      warning: scope.warning,
      statusReason: scope.statusReason,
    },
    version: typeof slimRoot.version === 'string' ? slimRoot.version : null,
    imageRefs: [],
    refNames: {},
    imageNodeIds: [],
    exportNodeIds: [],
    nodeNames: {},
    missingNodeIds: [],
    remoteIds: collectRemoteComponentIds(slimRoot.components),
    // For a node link: whether the requested node is itself the page, and
    // whether it lies on the resolved page.
    requestedNodeIsPage: !!(requestedNodeId && index?.byId(requestedNodeId)?.type === 'CANVAS'),
    nodeOnPage: null,
  };
  if (scope.scopeMode === 'current-page' && scope.lockStatus !== 'locked') return summary;

  const imageRefs = new Set();
  const out = { parser: walker, imageRefs, refNames: summary.refNames,
    nodeIds: summary.imageNodeIds, exportNodeIds: summary.exportNodeIds, nodeNames: summary.nodeNames };
  if (index) {
    const missing = new Set();
    const onPage = index.collectScope(scopedRoot, { ...out, missing }, requestedNodeId);
    if (requestedNodeId && scopeEntry.confirmNode === true) summary.nodeOnPage = onPage;
    summary.missingNodeIds = Array.from(missing);
  } else {
    tree.collect(scopedRoot, out);
  }
  if (imageRefs.size > limits.maxImageRefs || summary.imageNodeIds.length > limits.maxImageNodes) {
    throw new FigmaReaderError('too-large');
  }
  summary.imageRefs = Array.from(imageRefs);
  return summary;
}

function collectRemoteComponentIds(components) {
  if (!components || typeof components !== 'object' || Array.isArray(components)) return [];
  const remote = [];
  for (const [id, component] of Object.entries(components)) {
    if (component && typeof component === 'object' && component.remote === true) remote.push(id);
  }
  return remote;
}

// The summary of a /files/{key}/nodes response (PR-3b-3 component lookups):
// which requested ids Figma answered, and the image fills reachable from the
// answered nodes, following references that resolve inside the response.
// References that do not resolve here are reported as missing.
function summarizeFigmaNodesEnvelope(slimRoot, lookupIds, limits = FIGMA_READER_LIMITS) {
  const { FigmaParser } = require('./figma');
  const walker = Object.create(FigmaParser.prototype);
  const nodes = slimRoot && slimRoot.nodes && typeof slimRoot.nodes === 'object' && !Array.isArray(slimRoot.nodes)
    ? slimRoot.nodes
    : null;
  if (!nodes) throw new FigmaReaderError('invalid-shape');
  const ids = Array.isArray(lookupIds) ? lookupIds.filter(id => typeof id === 'string') : [];
  const foundIds = [];
  const absentIds = [];
  const remoteIds = new Set();
  const present = new Set();
  const imageRefs = new Set();
  const refNames = {};
  const references = new Set();
  for (const id of ids) {
    const entry = Object.prototype.hasOwnProperty.call(nodes, id) ? nodes[id] : null;
    if (!entry || typeof entry !== 'object' || !entry.document || typeof entry.document !== 'object') {
      absentIds.push(id);
      continue;
    }
    foundIds.push(id);

    for (const remoteId of collectRemoteComponentIds(entry.components)) remoteIds.add(remoteId);
    // Every local dependency is already in one of the answered trees.
    tree.collect(entry.document, { parser: walker, imageRefs, refNames, references, present });
  }
  for (const id of foundIds) present.add(id);
  const missingNodeIds = Array.from(references).filter(id => !present.has(id));
  if (imageRefs.size > limits.maxImageRefs) throw new FigmaReaderError('too-large');
  return {
    envelope: 'nodes',
    version: typeof slimRoot.version === 'string' ? slimRoot.version : null,
    foundIds,
    absentIds,
    remoteIds: Array.from(remoteIds),
    imageRefs: Array.from(imageRefs),
    refNames,
    missingNodeIds,
  };
}

// In-process reader: write(chunk) synchronously, end() returns the summary.
function createFigmaDocumentReader({ scopeEntry = null, limits = FIGMA_READER_LIMITS, locateNodeId = null } = {}) {
  const tokenizer = createFigmaDocumentTokenizer(limits, { locateNodeId });
  return {
    write(chunk) { tokenizer.write(chunk); },
    get located() { return tokenizer.located; },
    end() {
      const { document } = tokenizer.end();
      if (scopeEntry && scopeEntry.envelope === 'nodes') {
        return summarizeFigmaNodesEnvelope(document, scopeEntry.lookupIds, limits);
      }
      return summarizeFigmaDocument(document, scopeEntry, limits);
    },
  };
}

function safeReaderReason(error) {
  return error && error._crateFigmaReaderSafe && typeof error.reason === 'string' ? error.reason : 'reader-failed';
}

function getParentPort() {
  if (process.parentPort) return process.parentPort;
  if (typeof process.on === 'function' && typeof process.send === 'function') {
    return {
      on(eventName, handler) {
        process.on(eventName, message => handler({ data: message }));
      },
      postMessage(message) {
        process.send(message);
      },
    };
  }
  return null;
}

// Process protocol (one document at a time, optional jobId echoed on every response):
//   parent -> { type: 'start', scopeEntry, locateNodeId? } | { type: 'chunk', data } | { type: 'end' }
//   worker -> { type: 'ack', bytes } | { type: 'located', pageId, pageName } (once, before
//              that chunk's ack) | { type: 'done', summary } | { type: 'error', reason }
function startFigmaStreamWorkerProcess(port = getParentPort(), { exitWhenDone = false } = {}) {
  if (!port) return false;
  let reader = null;
  let finished = false;
  let locatedSent = false;
  // The host owns teardown. Forked readers also exit on parent disconnect.
  if (exitWhenDone && typeof process.on === 'function' && typeof process.send === 'function') {
    process.on('disconnect', () => process.exit(0));
  }
  let jobId;
  const reply = message => port.postMessage(jobId === undefined ? message : { ...message, jobId });
  const fail = (reason) => {
    if (finished) return;
    finished = true;
    reader = null;
    reply({ type: 'error', reason });
  };
  port.on('message', (event) => {
    if (finished) return;
    const message = event && event.data;
    try {
      if (!message || typeof message !== 'object') throw new FigmaReaderError('invalid-message');
      if (message.type === 'start') {
        if (reader) throw new FigmaReaderError('invalid-message');
        jobId = message.jobId;
        if (jobId !== undefined && !Number.isSafeInteger(jobId)) throw new FigmaReaderError('invalid-message');
        locatedSent = false;
        const locateNodeId = typeof message.locateNodeId === 'string' &&
          message.locateNodeId.length > 0 && message.locateNodeId.length <= 256
          ? message.locateNodeId
          : null;
        reader = createFigmaDocumentReader({ scopeEntry: message.scopeEntry || null, locateNodeId });
        return;
      }
      if (!reader || message.jobId !== jobId) throw new FigmaReaderError('invalid-message');
      if (message.type === 'chunk') {
        const data = message.data;
        if (!data || typeof data.byteLength !== 'number') throw new FigmaReaderError('invalid-message');
        reader.write(Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        const located = reader.located;
        if (located && !locatedSent) {
          locatedSent = true;
          reply({ type: 'located', pageId: located.pageId, pageName: located.pageName });
        }
        reply({ type: 'ack', bytes: data.byteLength });
        return;
      }
      if (message.type === 'end') {
        const summary = reader.end();
        reader = null;
        locatedSent = false;
        reply({ type: 'done', summary });
        jobId = undefined;
        return;
      }
      throw new FigmaReaderError('invalid-message');
    } catch (error) {
      fail(safeReaderReason(error));
    }
  });
  return true;
}

if (require.main === module || process.parentPort) {
  startFigmaStreamWorkerProcess(getParentPort(), { exitWhenDone: true });
}

module.exports = {
  FIGMA_READER_LIMITS,
  FigmaReaderError,
  createFigmaDocumentReader,
  createFigmaDocumentTokenizer,
  startFigmaStreamWorkerProcess,
  summarizeFigmaDocument,
  summarizeFigmaNodesEnvelope,
};
