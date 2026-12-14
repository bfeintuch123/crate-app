'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { nativeHelper } = require('./native-helper');
const { normalizePsdExternalPath } = require('./xml-path');
const { readPsd } = require('ag-psd');
const { createReader } = require('ag-psd/dist/psdReader');
const { readVersionAndDescriptor } = require('ag-psd/dist/descriptor');

const MAX_PARSE_FILE_SIZE = 300 * 1024 * 1024;
const MAX_POOLED_PSD_REQUESTS = 16;
const MAX_POOLED_RSS_BYTES = 256 * 1024 * 1024;
// The parent retires idle entries after 30 s. Leave time for its shutdown
// message before this orphan timer can race a last reuse.
const POOLED_IDLE_TIMEOUT_MS = 35_000;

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

function getSourceIdentity(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

// Keep declarations intact for the worker's wire inventory. Only switch away
// from a missing declaration when a saved local alternative actually exists.
function resolvePsdLink(link, sourcePath) {
  const full = normalizePsdExternalPath(link?.fullPath);
  const raw = link?.relPath || link?.relativePath;
  const relative = typeof raw === 'string' && raw && !/^[\/]|[:\\\x00-\x1f]/.test(raw)
    ? path.resolve(path.dirname(sourcePath), raw) : '';
  const original = normalizePsdExternalPath(link?.originalPath);
  if (relative || original) {
    for (const candidate of new Set([full, relative, original])) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
  }
  return full || original || relative;
}

// ag-psd exposes CC relPath as relativePath. Preserve the literal fullPath
// for the worker protocol when it already names the chosen local file.
function resolveFallbackLinks(psd, filePath, requireExisting = false) {
  function resolve(link) {
    if (!link || !(link.relativePath || link.relPath || link.originalPath)) return;
    const candidate = resolvePsdLink(link, filePath);
    if (candidate && candidate !== normalizePsdExternalPath(link.fullPath) &&
        (!requireExisting || fs.existsSync(candidate))) link.fullPath = candidate;
  }
  function visit(item, depth) {
    if (depth > 64) throw new Error('asset_baseline_psd_metadata_limit');
    resolve(item.linkedFile);
    for (const file of item.linkedFiles || []) resolve(file.linkedFile);
    for (const layer of item.children || []) visit(layer, depth + 1);
  }
  visit(psd, 0);
}

function nativePsdAvailable() {
  return readPsd.name === 'readPsd' && nativeHelper.isAvailable();
}

function isPsdFormatError(code) {
  return ['psd_invalid_signature', 'psd_unsupported_version', 'psd_unsupported_channels',
    'psd_unsupported_depth', 'psd_framing_bounds', 'psd_invalid_layer_signature', 'psd_link_tail',
    'unsupported-link-form', 'unsupported-additional-signature', 'open-descriptor-error',
    'link-descriptor-error'].includes(code) || (typeof code === 'string' && code.startsWith('psd_descriptor_'));
}

// Only a decoder mismatch or an unavailable operation permits a second
// decoder. Never retry admission, source, I/O or helper failures as a full read.
function canFallbackNativePsd(error) {
  const code = error?.code || error?.message;
  return ['native_helper_unavailable', 'unknown_op'].includes(code) || isPsdFormatError(code);
}

function isDeterministicPsdParseError(error) {
  const code = error?.code || error?.message;
  return isPsdFormatError(code) || ['Invalid realMask size', 'Invalid layer size', 'Invalid mask size',
    'psd_coverage_limit', 'asset_baseline_psd_metadata_invalid', 'asset_baseline_psd_metadata_limit'].includes(code) ||
    (typeof code === 'string' && code.startsWith('Invalid size: '));
}

function matchesPsdIdentity(stat, identity) {
  return stat.isFile() && Number(stat.size) === identity?.size &&
    ['dev', 'ino', 'mtimeNs', 'ctimeNs'].every(key => String(stat[key]) === identity[key]);
}

function checkPsdFallback(filePath, before, worker, issues) {
  const check = stat => {
    if (!stat.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== stat[key])) {
      throw new Error('asset_baseline_source_changed');
    }
  };
  check(fs.lstatSync(filePath, { bigint: true }));
  // Add Files checks the wire inventory against ag-psd's records separately.
  // Other callers could interpret a silently dropped link block as a deletion.
  if (worker || !issues.some(isPsdFormatError)) return;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    check(fs.fstatSync(fd, { bigint: true }));
    const links = {};
    inspectPsdLinkFraming(psdWindow(fd, Number(before.size)), null, null, links);
    check(fs.fstatSync(fd, { bigint: true }));
    check(fs.lstatSync(filePath, { bigint: true }));
    if (links.inBlock ||
        (issues.includes('open-descriptor-error') && !links.open) ||
        (issues.includes('link-descriptor-error') && !links.external)) {
      throw new Error('asset_baseline_psd_metadata_invalid');
    }
  } finally { fs.closeSync(fd); }
}

async function readNativePsd(filePath, {
  includeDigest = true, includeEmbeddedDigests = true, worker = false,
} = {}) {
  if (!nativePsdAvailable()) return null;
  const before = await fs.promises.lstat(filePath, { bigint: true });
  if (!before.isFile()) throw new Error('asset_baseline_source_not_file');
  if (before.size > BigInt(MAX_PARSE_FILE_SIZE)) throw new Error('asset_baseline_source_too_large');
  let parsed;
  try {
    parsed = await nativeHelper.parsePsd(filePath, { includeDigest, includeEmbeddedDigests, maxFileBytes: MAX_PARSE_FILE_SIZE });
  } catch (err) {
    if (!canFallbackNativePsd(err)) throw err;
    checkPsdFallback(filePath, before, worker, [err.code || err.message]);
    return null;
  }
  const { sourceIdentity, sourceDigest, linkedRecords, embeddedRecords } = parsed;
  const after = await fs.promises.lstat(filePath, { bigint: true });
  if (!matchesPsdIdentity(before, sourceIdentity) || !matchesPsdIdentity(after, sourceIdentity) ||
      (includeDigest && !/^[a-f0-9]{64}$/.test(sourceDigest))) throw new Error('asset_baseline_source_changed');
  if (parsed.incomplete || parsed.issues?.length) {
    checkPsdFallback(filePath, before, worker, parsed.issues || []);
    return null;
  }
  if (!Array.isArray(linkedRecords) || !Array.isArray(embeddedRecords) ||
      ![parsed.linkedPaths, parsed.mediaPaths].every(paths => Array.isArray(paths) &&
        paths.length <= PSD_METADATA_RECORD_COUNT && paths.every(value => typeof value === 'string')) ||
      linkedRecords.length + embeddedRecords.length > PSD_METADATA_RECORD_COUNT) throw new Error('asset_baseline_psd_metadata_invalid');
  const records = [...linkedRecords, ...embeddedRecords].sort((a, b) => a.recordIndex - b.recordIndex);
  const linkedFiles = [];
  const additionalPaths = [];
  const slices = new Map();
  for (const [index, record] of records.entries()) {
    if (record.recordIndex !== index || typeof record.name !== 'string' || typeof record.id !== 'string' ||
        !Number.isInteger(record.version) || record.version < 1 || record.version > 8 ||
        !(record.layerIndex === null || (Number.isInteger(record.layerIndex) && record.layerIndex >= 0))) {
      throw new Error('asset_baseline_psd_metadata_invalid');
    }
    const file = { id: record.id, name: record.name };
    if (record.type === 'liFD') {
      const { dataOffset, byteLength, sha256 } = record;
      if (!Number.isSafeInteger(dataOffset) || dataOffset <= 0 || !Number.isSafeInteger(byteLength) ||
          byteLength < 0 || byteLength > sourceIdentity.size - dataOffset ||
          (includeEmbeddedDigests && !/^[a-f0-9]{64}$/.test(sha256))) throw new Error('asset_baseline_psd_metadata_invalid');
      const slice = { filePath, sourceIdentity, dataOffset, byteLength, sha256 };
      slices.set(file, slice);
      if (!worker) file.nativeSlice = slice;
    } else if (record.type === 'liFE') {
      const { declaredPath, originalPath, relativePath, fileSize } = record;
      const resolved = normalizePsdExternalPath(record.fullPath);
      const declared = normalizePsdExternalPath(declaredPath);
      const fullPath = worker && (declared === resolved || !resolved || !fs.existsSync(resolved))
        ? declaredPath : resolved || declaredPath;
      file.linkedFile = { fullPath, originalPath, relativePath, fileSize, name: record.linkName || '' };
    } else if (record.type === 'liFA') {
      const fullPath = normalizePsdExternalPath(record.fullPath);
      if (fullPath) file.linkedFile = { fullPath };
    } else {
      throw new Error('asset_baseline_psd_metadata_invalid');
    }
    // Layer-owned embedded records must never shift global resource indexes.
    if (record.layerIndex === null) linkedFiles.push(file);
    else if (worker) return null; // preserve nested layer paths with the full decoder
    else if (file.linkedFile) additionalPaths.push(file.linkedFile.fullPath);
  }
  if (!linkedRecords.some(record => record.fullPath)) additionalPaths.push(...parsed.linkedPaths);
  if (!worker) additionalPaths.push(...parsed.mediaPaths);
  const psd = { linkedFiles, children: additionalPaths.map(fullPath => ({ linkedFile: { fullPath } })) };
  return { psd, sourceDigest, sourceIdentity, byteLength: sourceIdentity.size, slices, records };
}

async function extractNativePsdSlice(slice, destination, directory) {
  const { filePath, sourceIdentity, dataOffset, byteLength, sha256 } = slice;
  const parent = path.dirname(destination);
  const stat = fs.lstatSync(parent, { bigint: true });
  const sameParent = current => current.isDirectory() && current.dev === stat.dev && current.ino === stat.ino &&
    fs.realpathSync.native(parent) === directory.realPath;
  if (!sameParent(stat) || Number(stat.dev) !== directory.dev || Number(stat.ino) !== directory.ino ||
      !matchesPsdIdentity(fs.lstatSync(filePath, { bigint: true }), sourceIdentity)) {
    throw new Error('asset_baseline_source_changed');
  }
  const result = await nativeHelper.extractPsdEmbedded({
    filePath: fs.realpathSync.native(filePath), sourceIdentity, dataOffset, byteLength, maxFileBytes: MAX_PARSE_FILE_SIZE,
    destDir: directory.realPath, parentDev: String(stat.dev), parentIno: String(stat.ino),
    leafName: path.basename(destination), expectedDigest: sha256,
  });
  const output = fs.lstatSync(destination, { bigint: true });
  if (!sameParent(fs.lstatSync(parent, { bigint: true })) || !matchesPsdIdentity(output, result?.outputIdentity) || output.nlink !== 1n ||
      (output.mode & 0o777n) !== 0o600n || output.size !== BigInt(byteLength)) throw new Error('asset_baseline_psd_output_changed');
  try {
    if (result.size !== byteLength || !/^[a-f0-9]{64}$/.test(result.sha256) || (sha256 && sha256 !== result.sha256) ||
        !matchesPsdIdentity(fs.lstatSync(filePath, { bigint: true }), sourceIdentity)) throw new Error('asset_baseline_source_changed');
    return result;
  } catch (error) {
    if (sameParent(fs.lstatSync(parent, { bigint: true })) &&
        matchesPsdIdentity(fs.lstatSync(destination, { bigint: true }), result.outputIdentity)) fs.unlinkSync(destination);
    throw error;
  }
}

function parsePsd(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('asset_baseline_source_not_file');
  if (stat.size > MAX_PARSE_FILE_SIZE) throw new Error('asset_baseline_source_too_large');

  const sourceBuffer = fs.readFileSync(filePath);
  const sourceDigest = crypto.createHash('sha256').update(sourceBuffer).digest('hex');
  // Metadata-only read. No bitmap budget (-Infinity, not 0: a negative pattern
  // size would otherwise raise a finite budget) keeps ag-psd from decoding
  // document patterns, which it would otherwise allocate here.
  const psd = readPsd(sourceBuffer, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    totalMemoryLimit: -Infinity,
  });
  resolveFallbackLinks(psd, filePath, true);
  return { psd, sourceIdentity: getSourceIdentity(stat), sourceDigest,
    framing: inspectPsdLinkFraming(sourceBuffer) };
}

// The Add Files protocol deliberately compares two inventories. Retain the
// independent framing walk on the same pinned file without loading its pixels.
function psdWindow(fd, length) {
  let start = -1;
  let window;
  function range(at, end) {
    if (at < 0 || end > length || end < at || end - at > 65536) throw new Error('framing-bounds');
    if (start < 0 || at < start || end > start + window.length) {
      start = at;
      window = Buffer.allocUnsafe(Math.min(65536, length - start));
      for (let n = 0; n < window.length;) {
        const count = fs.readSync(fd, window, n, window.length - n, start + n);
        if (!count) throw new Error('asset_baseline_source_changed');
        n += count;
      }
    }
    return window.subarray(at - start, end - start);
  }
  return {
    length, subarray: range,
    readUInt8: at => range(at, at + 1)[0],
    readUInt16BE: at => range(at, at + 2).readUInt16BE(),
    readInt16BE: at => range(at, at + 2).readInt16BE(),
    readUInt32BE: at => range(at, at + 4).readUInt32BE(),
    toString: (encoding, at, end) => range(at, end).toString(encoding),
  };
}

async function parseWorkerPsd(filePath) {
  const native = await readNativePsd(filePath, { worker: true, includeEmbeddedDigests: false });
  if (!native) return parsePsd(filePath);
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let transferred = false;
  try {
    const check = () => {
      if (!matchesPsdIdentity(fs.fstatSync(fd, { bigint: true }), native.sourceIdentity) ||
          !matchesPsdIdentity(fs.lstatSync(filePath, { bigint: true }), native.sourceIdentity)) {
        throw new Error('asset_baseline_source_changed');
      }
    };
    check();
    const layers = [], ranges = new Map();
    const framing = inspectPsdLinkFraming(psdWindow(fd, native.byteLength), layers, ranges);
    check();
    // The pinned media decoder supplies more than paths. Preserve every
    // unresolved obligation and alternate layer domain through that decoder.
    if (framing.status !== 'framed' || framing.mediaCarriers.length) return parsePsd(filePath);
    if (framing.records.length !== native.records.length || framing.records.some((record, i) =>
      ['id', 'carrier', 'type', 'version', 'layerIndex'].some(key => record[key] !== native.records[i][key]))) {
      throw new Error('asset_baseline_psd_metadata_invalid');
    }
    for (const [index, { dataOffset, byteLength }] of ranges) {
      const record = native.records[index];
      if (record.dataOffset !== dataOffset || record.byteLength !== byteLength) {
        throw new Error('asset_baseline_psd_metadata_invalid');
      }
    }
    const children = native.psd.children;
    const stack = [children];
    for (const layer of layers.reverse()) {
      if (layer.divider === 3) {
        if (stack.length <= 1) return parsePsd(filePath);
        stack.pop();
      } else {
        stack.at(-1).unshift(layer);
        if (layer.divider === 1 || layer.divider === 2) stack.push(layer.children = []);
      }
    }
    if (stack.length !== 1) return parsePsd(filePath);
    // Parent-owned stages and their ACK/cleanup rules stay unchanged. Read
    // only the authorized liFD ranges, one transfer credit at a time.
    const dataFor = file => {
      const slice = native.slices.get(file);
      if (!slice) return null;
      return {
        byteLength: slice.byteLength,
        read(bytes, offset) {
          let n = 0;
          while (n < bytes.length) {
            const count = fs.readSync(fd, bytes, n, bytes.length - n, slice.dataOffset + offset + n);
            if (!count) throw new Error('asset_baseline_source_changed');
            n += count;
          }
        },
      };
    };
    const sourceIdentity = getSourceIdentity(fs.fstatSync(fd));
    transferred = true;
    return { psd: native.psd, sourceDigest: native.sourceDigest, sourceIdentity, framing, dataFor, check, close: () => fs.closeSync(fd) };
  } finally {
    if (!transferred) fs.closeSync(fd);
  }
}

// A bounded section walk, not a second PSD/descriptor parser. This supplies
// wire facts absent from ag-psd's parsed objects. It cannot establish that this
// named smart-object domain contains every reference required by a PSD.
const PSB_LARGE_KEYS = new Set([
  'LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD',
]);
function inspectPsdLinkFraming(buffer, layers = null, ranges = null, linkCheck = null) {
  let psb = false;
  const facts = { domain: 'psd-v1-link-and-media-descriptors', version: 3,
    status: 'incomplete', records: [], mediaCarriers: [], keys: [], resourceIds: [], issues: [], notes: [] };
  let offset = 0;
  let blocks = 0;
  let issueCount = 0;
  let recordUnits = 0;
  const layerIds = new Map();
  const mediaLayerScopes = new WeakMap();
  let currentLayerScope = null;
  let layerRecords = 0, alternateDepth = 0;
  const issue = reason => {
    if (++issueCount > 128) throw new Error('coverage-limit');
    facts.issues.push(reason);
  };
  function need(bytes, end) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || offset > end || bytes > end - offset) throw new Error('framing-bounds');
  }
  function skip(bytes, end) { need(bytes, end); offset += bytes; }
  function u32(end) { need(4, end); const n = buffer.readUInt32BE(offset); offset += 4; return n; }
  function u16(end) { need(2, end); const n = buffer.readUInt16BE(offset); offset += 2; return n; }
  function signature(end) { need(4, end); const s = buffer.toString('ascii', offset, offset + 4); offset += 4; return s; }
  function section(end, large = false) { const size = large ? length64(end) : u32(end); need(size, end); return offset + size; }
  function length64(end) {
    if (u32(end) !== 0) throw new Error('unsupported-large-length');
    return u32(end);
  }
  function unicode(end) {
    const units = u32(end);
    if (units > 16384) throw new Error('coverage-limit');
    skip(units * 2, end);
  }
  function descriptorReader(end) {
    const window = buffer.subarray(offset, Math.min(offset + 65536, end));
    return createReader(window.buffer, window.byteOffset, window.length);
  }
  function mediaDescriptor(end, carrier, carrierIndex, layerIndex) {
    if (facts.mediaCarriers.length >= 128) throw new Error('coverage-limit');
    const item = { carrier, carrierIndex, layerIndex, layerId: null, status: 'unresolved', version: null,
      pixelSourceType: null, rawPixelSourceType: null, tailBytes: null, references: [], reason: null,
      payloadDigest: crypto.createHash('sha256').update(buffer.subarray(offset, end)).digest('hex') };
    facts.mediaCarriers.push(item);
    mediaLayerScopes.set(item, currentLayerScope);
    try {
      const reader = descriptorReader(end);
      const desc = readVersionAndDescriptor(reader, true);
      item.tailBytes = end - offset - reader.offset;
      item.version = typeof (carrier === '1075' ? desc.Vrsn : desc.descVersion) === 'number'
        ? (carrier === '1075' ? desc.Vrsn : desc.descVersion) : null;
      if (item.tailBytes) issue('unexplained-media-tail');
      if (item.version !== 1) issue('unsupported-media-descriptor-version');
      function reference(frameReader, association) {
        if (item.references.length >= 128) throw new Error('coverage-limit');
        const raw = frameReader === undefined ? null : copyPsdMetadata(frameReader);
        const type = frameReader?.frameReaderType;
        const link = frameReader?.['Lnk '];
        const knownVideo = carrier === 'PxSc' && item.pixelSourceType === 1986285651 && type === 1364477522;
        const reason = !frameReader || typeof frameReader !== 'object' || Array.isArray(frameReader)
          || frameReader.descVersion !== 1 || !link || typeof link !== 'object' || Array.isArray(link)
          || link.descVersion !== (carrier === '1075' ? 1 : 2)
          ? 'unsupported-media-reference-shape'
          : (carrier === '1075' ? 'unverified-timeline-frame-reader-type' : (knownVideo ? null : 'unsupported-video-reader-type'));
        item.references.push({ ...association, frameReader: raw, reason });
        if (recordUnits + JSON.stringify(item).length > 32768) throw new Error('coverage-limit');
        if (reason) issue(reason);
      }
      if (carrier === '1075') {
        const groups = desc.audioClipGroupList?.audioClipGroupList;
        if (groups !== undefined && !Array.isArray(groups)) throw new Error('unsupported-media-group-shape');
        if ((groups || []).length > 128) throw new Error('coverage-limit');
        for (const [groupIndex, group] of (groups || []).entries()) {
          if (!group || !Array.isArray(group.audioClipList)) throw new Error('unsupported-media-clip-shape');
          if (group.audioClipList.length > 128) throw new Error('coverage-limit');
          for (const [clipIndex, clip] of group.audioClipList.entries()) {
            if (!clip || typeof clip !== 'object') throw new Error('unsupported-media-clip-shape');
            reference(clip.frameReader, { groupIndex, clipIndex,
              groupId: group.groupID ?? null, clipId: clip.clipID ?? null });
          }
        }
      } else {
        item.rawPixelSourceType = desc.pixelSourceType === undefined ? null : copyPsdMetadata(desc.pixelSourceType);
        item.pixelSourceType = typeof desc.pixelSourceType === 'number' ? desc.pixelSourceType : null;
        // Keep a wire reference even when ag-psd drops an unknown pixel source.
        reference(desc.frameReader, { groupIndex: null, clipIndex: null, groupId: null, clipId: null });
      }
      item.status = 'decoded';
    } catch (error) {
      item.reason = error.message === 'coverage-limit' || error.message === 'asset_baseline_psd_metadata_limit'
        ? 'coverage-limit' : 'media-descriptor-decode-or-shape-error';
      issue(item.reason);
    }
    recordUnits += JSON.stringify(item).length;
    if (recordUnits > 32768) throw new Error('coverage-limit');
  }
  function linkRecords(end, carrier, layerIndex) {
    while (offset < end) {
      if (facts.records.length >= 8192) throw new Error('coverage-limit');
      const size = length64(end);
      need(size, end);
      const recordEnd = offset + size;
      const type = signature(recordEnd);
      const version = u32(recordEnd);
      need(1, recordEnd);
      const idBytes = buffer.readUInt8(offset++);
      need(idBytes, recordEnd);
      const id = buffer.toString('latin1', offset, offset + idBytes);
      offset += idBytes;
      const item = { carrier, layerIndex, id, type, version, tailBytes: null };
      recordUnits += JSON.stringify(item).length;
      if (recordUnits > 32768) throw new Error('coverage-limit');
      facts.records.push(item);
      const knownLayout = ['liFD', 'liFE', 'liFA'].includes(type) && version >= 1;
      const supported = knownLayout && version <= 8;
      if (!supported) issue('unsupported-link-form');
      if (!supported && !linkCheck) {
        offset = recordEnd;
      } else {
        // A newer version can still have a valid ag-psd prefix. Check that
        // prefix for fallback only, without claiming complete wire coverage.
        if (!knownLayout) throw new Error('unsupported-link-form');
        unicode(recordEnd);
        skip(8, recordEnd); // file type and creator
        const dataSize = length64(recordEnd);
        need(1, recordEnd);
        const hasDescriptor = buffer.readUInt8(offset++);
        if (hasDescriptor > 1) throw new Error('invalid-open-descriptor-flag');
        function descriptor() {
          const reader = descriptorReader(recordEnd);
          // The pinned decoder implements variable descriptors. The bounded
          // view prevents a malformed descriptor consuming another record.
          const value = readVersionAndDescriptor(reader);
          skip(reader.offset, recordEnd);
          return value;
        }
        if (hasDescriptor) {
          const open = descriptor();
          // The pinned linked-file handler dereferences compInfo unconditionally.
          if (linkCheck && open.compInfo == null) throw new Error('invalid-open-descriptor');
          if (linkCheck) linkCheck.open = true;
        }
        if (type === 'liFE') {
          descriptor();
          if (linkCheck) linkCheck.external = true;
        }
        if (type === 'liFE' && version > 3) skip(16, recordEnd);
        const fileSize = type === 'liFE' ? length64(recordEnd) : 0;
        if (type === 'liFA') skip(8, recordEnd);
        if (type === 'liFD') {
          ranges?.set(facts.records.length - 1, { dataOffset: offset, byteLength: dataSize });
          skip(dataSize, recordEnd);
        }
        if (version >= 5) unicode(recordEnd);
        if (version >= 6) skip(8, recordEnd);
        if (version >= 7) skip(1, recordEnd);
        if (type === 'liFE' && version === 2) skip(fileSize, recordEnd);
        // Like ag-psd, consume Photoshop's optional extension up to the
        // declared end. Only dataSize belongs to the embedded payload.
        if (version === 8 || (type === 'liFD' && version === 2)) offset = recordEnd;
        item.tailBytes = recordEnd - offset;
        if (item.tailBytes) issue('unexplained-link-tail');
        offset = recordEnd;
      }
      skip((4 - size % 4) % 4, end);
    }
  }
  function additional(end, layerIndex) {
    while (offset < end) {
      // Both the Pascal name and tagged blocks may have four-byte padding.
      let padding = 0;
      while (offset < end && buffer.readUInt8(offset) === 0) {
        if (++padding > 3) throw new Error('framing-bounds');
        offset++;
      }
      if (end - offset < 12) {
        while (offset < end) if (buffer.readUInt8(offset++) !== 0) issue('unexplained-additional-tail');
        return;
      }
      if (++blocks > 8192) throw new Error('coverage-limit');
      const sig = signature(end);
      if (!['8BIM', '8B64'].includes(sig)) throw new Error('unsupported-additional-signature');
      const key = signature(end);
      if (facts.keys.length < 128 && !facts.keys.includes(key)) facts.keys.push(key);
      const isLinkBlock = ['lnk2', 'lnkD', 'lnk3', 'lnkE'].includes(key);
      if (linkCheck && isLinkBlock) linkCheck.inBlock = true;
      const blockSize = sig === '8B64' || (psb && PSB_LARGE_KEYS.has(key)) ? length64(end) : u32(end);
      need(blockSize, end);
      const blockEnd = offset + blockSize;
      const size = blockEnd - offset;
      if (['Layr', 'Lr16', 'Lr32'].includes(key)) {
        if (!facts.notes.includes('alternate-layer-carrier-domain-unverified')) facts.notes.push('alternate-layer-carrier-domain-unverified');
        // Alternate carriers do not prove a global wire/parsed inventory match.
        // Still walk their bounded record layout: malformed declared records
        // cannot disappear merely because this carrier's domain is unverified.
        if (++alternateDepth > 4) throw new Error('coverage-limit');
        const savedLayerIds = new Map(layerIds);
        layerIds.clear();
        try { layerInfo(blockEnd); }
        finally {
          layerIds.clear(); for (const [index, id] of savedLayerIds) layerIds.set(index, id);
          alternateDepth--;
        }
      }
      if (layers && layerIndex !== null && !alternateDepth) {
        const layer = layers[layerIndex];
        if (key === 'lsct' || key === 'lsdk') layer.divider = u32(blockEnd);
        if (key === 'PlLd' || key === 'SoLd' || key === 'SoLE') {
          const marker = signature(blockEnd), version = u32(blockEnd);
          let id, type;
          if (key === 'PlLd') {
            if (marker !== 'plcL' || version !== 3) throw new Error('placed-layer');
            need(1, blockEnd);
            const len = buffer.readUInt8(offset++);
            need(len, blockEnd);
            id = buffer.toString('latin1', offset, offset + len);
            skip(len + 12, blockEnd);
            type = u32(blockEnd);
          } else {
            if (marker !== 'soLD' || ![4, 5].includes(version)) throw new Error('placed-layer');
            const desc = readVersionAndDescriptor(descriptorReader(blockEnd), true);
            id = desc.Idnt;
            type = desc.Type;
          }
          const label = ['unknown', 'vector', 'raster', 'image stack'][type];
          if (!label || typeof id !== 'string' || (layer.placedLayer && layer.placedLayer.id !== id)) throw new Error('placed-layer');
          layer.placedLayer = { id, type: label };
        }
      }
      if (key === 'lyid' && layerIndex !== null) {
        if (size !== 4 || layerIds.has(layerIndex)) issue('ambiguous-layer-id');
        else layerIds.set(layerIndex, u32(blockEnd));
      }
      if (isLinkBlock) {
        linkRecords(blockEnd, key, layerIndex);
        if (linkCheck) linkCheck.inBlock = false;
      }
      if (key === 'PxSc') mediaDescriptor(blockEnd, key, blocks, layerIndex);
      offset = blockEnd;
    }
  }
  function layerInfo(layerEnd) {
    need(2, layerEnd);
    const count = Math.abs(buffer.readInt16BE(offset)); offset += 2;
    layerRecords += count;
    if (layerRecords > 8192) throw new Error('coverage-limit');
    let channelBytes = 0;
    for (let index = 0; index < count; index++) {
      if (layers && !alternateDepth) layers.push({});
      skip(16, layerEnd);
      const channelCount = u16(layerEnd);
      if (channelCount > 56) throw new Error('unsupported-layer-channels');
      for (let c = 0; c < channelCount; c++) { skip(2, layerEnd); channelBytes += psb ? length64(layerEnd) : u32(layerEnd); }
      if (signature(layerEnd) !== '8BIM') throw new Error('invalid-layer-signature');
      skip(8, layerEnd); // blend mode, opacity, clipping, flags, filler
      const extraEnd = section(layerEnd);
      if (offset === extraEnd) continue;
      offset = section(extraEnd); // mask
      offset = section(extraEnd); // blending ranges
      need(1, extraEnd);
      const nameBytes = buffer.readUInt8(offset++);
      skip(nameBytes, extraEnd);
      const outerScope = currentLayerScope, layerScope = {};
      currentLayerScope = layerScope;
      try { additional(extraEnd, index); }
      finally { currentLayerScope = outerScope; }
      for (const carrier of facts.mediaCarriers) {
        if (mediaLayerScopes.get(carrier) === layerScope) carrier.layerId = layerIds.get(index) ?? null;
      }
    }
    skip(channelBytes, layerEnd);
    if (layers && layerEnd - offset > 3) throw new Error('framing-bounds');
    while (offset < layerEnd) if (buffer.readUInt8(offset++) !== 0) issue('unexplained-layer-tail');
  }
  try {
    const end = buffer.length;
    if (signature(end) !== '8BPS') throw new Error('unsupported-psd-version');
    const version = u16(end);
    if (version !== 1 && version !== 2) throw new Error('unsupported-psd-version');
    psb = version === 2;
    skip(6, end);
    const channels = u16(end);
    skip(8, end); // dimensions; semantic decoding belongs to ag-psd
    if (channels < 1 || channels > 56 || ![1, 8, 16, 32].includes(u16(end))) throw new Error('unsupported-primary-layer-form');
    u16(end); // color mode already checked by the actual parser
    offset = section(end); // color-mode data
    const resourcesEnd = section(end);
    while (offset < resourcesEnd) {
      if (++blocks > 8192) throw new Error('coverage-limit');
      if (signature(resourcesEnd) !== '8BIM') throw new Error('unsupported-resource-signature');
      const id = u16(resourcesEnd);
      if (facts.resourceIds.length < 128 && !facts.resourceIds.includes(id)) facts.resourceIds.push(id);
      need(1, resourcesEnd);
      const nameBytes = buffer.readUInt8(offset++);
      skip(nameBytes + ((nameBytes + 1) % 2), resourcesEnd);
      const resourceEnd = section(resourcesEnd);
      const size = resourceEnd - offset;
      if (id === 1075) mediaDescriptor(resourceEnd, '1075', blocks, null);
      offset = resourceEnd;
      skip(size % 2, resourcesEnd);
    }
    const maskEnd = section(end, psb);
    if (offset < maskEnd) {
      const layerEnd = section(maskEnd, psb);
      const layerStart = offset;
      if (offset < layerEnd) {
        layerInfo(layerEnd);
      }
      offset = layerEnd;
      skip((layerEnd - layerStart) % 2, maskEnd);
      if (offset < maskEnd) { offset = section(maskEnd); additional(maskEnd, null); }
    }
    facts.status = facts.issues.length || facts.notes.length ? 'incomplete' : 'framed';
  } catch (error) {
    if (linkCheck && (error.syscall === 'read' || error.message === 'asset_baseline_source_changed')) throw error;
    if (facts.issues.length < 128) facts.issues.push(error.message === 'coverage-limit' ? 'coverage-limit' : 'unsupported-or-malformed-framing');
  }
  return facts;
}

const CHUNK_BYTES = 1024 * 1024;
const TEXT_UNITS = 16384;
const PSD_RECORD_PROTOCOL_VERSION = 3;
const PSD_METADATA_RECORD_UNITS = 65536;
const PSD_METADATA_TOTAL_UNITS = 4 * 1024 * 1024;
const PSD_METADATA_RECORD_COUNT = 8192;

// Preserve parsed metadata, not binary allocations. Reject excess metadata
// rather than truncate a token and accidentally turn it into an empty result.
function copyPsdMetadata(value, budget = { units: 0 }, depth = 0) {
  if (depth > 16) throw new Error('asset_baseline_psd_metadata_limit');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    budget.units += value.length;
    if (budget.units > PSD_METADATA_RECORD_UNITS) throw new Error('asset_baseline_psd_metadata_limit');
    return value;
  }
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) {
    throw new Error('asset_baseline_psd_metadata_invalid');
  }
  const keys = Object.keys(value);
  if (keys.length > 1024) throw new Error('asset_baseline_psd_metadata_limit');
  const result = Array.isArray(value) ? [] : Object.create(null);
  for (const key of keys) {
    if (value[key] === undefined) continue;
    budget.units += key.length;
    result[key] = copyPsdMetadata(value[key], budget, depth + 1);
  }
  return result;
}

async function sendPsdRecords(parsed, send, options = {}) {
  // Quick Package consumes individual records in-process. Only the worker
  // transport has a receiver that can unpack a batch.
  const batchRecords = options && options.batchRecords === true;
  const { psd, sourceIdentity, sourceDigest } = parsed;
  await send({ type: 'begin', protocolVersion: PSD_RECORD_PROTOCOL_VERSION, sourceIdentity, sourceDigest });
  let entryCount = 0;
  let embeddedCount = 0;
  let metadataCount = 0;
  let metadataUnits = 0;
  const linkedSources = [];
  const mediaSources = [];
  function collectLinkedFiles(files, layerPath) {
    if (files && !Array.isArray(files)) throw new Error('asset_baseline_psd_metadata_invalid');
    for (const file of files || []) {
      if (linkedSources.length >= PSD_METADATA_RECORD_COUNT) throw new Error('asset_baseline_psd_metadata_limit');
      linkedSources.push({ file, layerPath });
    }
  }
  collectLinkedFiles(psd.linkedFiles, null);
  // Only complete, short text records can share a credit. Leave room in
  // 64 KiB for the session and sequence envelope, including on UTF-16 IPC.
  const frameLimit = 64 * 1024 - 256;
  let pending = [];
  let frameBytes = 4;
  async function flushRecords() {
    if (!pending.length) return;
    if (pending.length < 8) {
      for (const { kind, text, index } of pending) await sendRecord(kind, text, null, index);
    } else {
      await send({ type: 'record-batch', records: '[' + pending.map(item => item.json).join(',') + ']' });
    }
    pending = [];
    frameBytes = 4;
  }
  async function record(kind, text, data, index) {
    if (!batchRecords) return sendRecord(kind, text, data, index);
    if (kind !== 'embedded' && text.length <= TEXT_UNITS) {
      const json = JSON.stringify([kind, index, text]);
      const bytes = Math.max(json.length * 2, Buffer.byteLength(json)) + 2;
      if (pending.length >= 128 || frameBytes + bytes > frameLimit) await flushRecords();
      if (frameBytes + bytes <= frameLimit) {
        pending.push({ kind, text, index, json });
        frameBytes += bytes;
        return;
      }
    }
    await flushRecords();
    await sendRecord(kind, text, data, index);
  }
  async function sendRecord(kind, text, data, index) {
    await send({ type: 'record', kind, index, textUnits: text.length, byteLength: data ? data.byteLength : 0 });
    for (let offset = 0; offset < text.length; offset += TEXT_UNITS) {
      await send({ type: 'text', text: text.slice(offset, offset + TEXT_UNITS) });
    }
    for (let offset = 0; data && offset < data.byteLength; offset += CHUNK_BYTES) {
      // ag-psd commonly returns a view of the entire source allocation. Electron
      // clones its backing store: a subarray here would send that whole source.
      let bytes = new Uint8Array(Math.min(CHUNK_BYTES, data.byteLength - offset));
      if (parsed.dataFor) data.read(bytes, offset);
      else bytes.set(data.subarray(offset, offset + bytes.length));
      const acknowledgement = send({ type: 'chunk', offset, bytes });
      bytes = null;
      await acknowledgement;
    }
    await send({ type: 'record-end' });
  }
  async function metadata(value) {
    if (metadataCount >= PSD_METADATA_RECORD_COUNT) throw new Error('asset_baseline_psd_metadata_limit');
    const text = JSON.stringify(copyPsdMetadata(value));
    metadataUnits += text.length;
    if (text.length > PSD_METADATA_RECORD_UNITS || metadataUnits > PSD_METADATA_TOTAL_UNITS) {
      throw new Error('asset_baseline_psd_metadata_limit');
    }
    await record('linked-metadata', text, null, metadataCount++);
  }
  await metadata({ origin: 'framing', facts: parsed.framing || { status: 'not-examined' } });
  const groups = psd.imageResources?.timelineInformation?.audioClipGroups;
  if (groups !== undefined && !Array.isArray(groups)) throw new Error('asset_baseline_psd_metadata_invalid');
  for (const [groupIndex, group] of (groups || []).entries()) {
    if (!group || !Array.isArray(group.audioClips)) throw new Error('asset_baseline_psd_metadata_invalid');
    for (const [clipIndex, clip] of group.audioClips.entries()) {
      if (mediaSources.length >= PSD_METADATA_RECORD_COUNT) throw new Error('asset_baseline_psd_metadata_limit');
      mediaSources.push({ carrier: '1075', layerPath: null, groupIndex, clipIndex,
        groupId: group.id ?? null, clipId: clip?.id ?? null, pixelSourceType: null, frameReader: clip?.frameReader ?? null });
    }
  }
  async function walkLayers(layers, parent = []) {
    if (parent.length > 64 || (layers && !Array.isArray(layers))) throw new Error('asset_baseline_psd_metadata_invalid');
    for (const [index, layer] of (layers || []).entries()) {
      if (!layer || typeof layer !== 'object') throw new Error('asset_baseline_psd_metadata_invalid');
      const layerPath = [...parent, index];
      if (layer.placedLayer !== undefined || layer.linkedFile !== undefined || layer.linkedFiles !== undefined || layer.pixelSource !== undefined) {
        await metadata({ origin: 'layer', layerPath,
          placedLayer: layer.placedLayer === undefined ? null : {
            id: layer.placedLayer.id ?? null, type: layer.placedLayer.type ?? null,
          }, linkedFile: layer.linkedFile ?? null });
      }
      if (layer.pixelSource !== undefined) {
        if (mediaSources.length >= PSD_METADATA_RECORD_COUNT) throw new Error('asset_baseline_psd_metadata_limit');
        mediaSources.push({ carrier: 'PxSc', layerPath, layerId: layer.id ?? null, groupIndex: null, clipIndex: null, groupId: null, clipId: null,
          pixelSourceType: layer.pixelSource?.type ?? null, frameReader: layer.pixelSource?.frameReader ?? null });
      }
      collectLinkedFiles(layer.linkedFiles, layerPath);
      await walkLayers(layer.children, layerPath);
    }
  }
  await walkLayers(psd.children);
  let embeddedIndex = 0;
  for (const [index, { file, layerPath }] of linkedSources.entries()) {
    if (!file || typeof file !== 'object' || (file.data && !(file.data instanceof Uint8Array))) {
      throw new Error('asset_baseline_psd_metadata_invalid');
    }
    const { data: payload, ...fields } = file;
    const data = parsed.dataFor ? parsed.dataFor(file) : payload;
    await metadata({ origin: 'linked-file', index, layerPath, metadata: fields, dataPresent: !!data,
      byteLength: data ? data.byteLength : 0, embeddedIndex: data ? embeddedIndex++ : null });
  }
  for (const [index, fields] of mediaSources.entries()) await metadata({ origin: 'media-reference', index, ...fields });
  async function walkLayerPaths(layers) {
    for (const layer of layers || []) {
      if (typeof layer.linkedFile?.fullPath === 'string') {
        await record('linked-path', layer.linkedFile.fullPath, null, entryCount++);
      }
      await walkLayerPaths(layer.children);
    }
  }
  await walkLayerPaths(psd.children);
  for (const { file } of linkedSources) {
    if (typeof file?.linkedFile?.fullPath === 'string') {
      await record('linked-path', file.linkedFile.fullPath, null, entryCount++);
    }
  }
  for (const media of mediaSources) {
    if (typeof media.frameReader?.link?.fullPath === 'string') {
      await record('linked-path', media.frameReader.link.fullPath, null, entryCount++);
    }
  }
  if (!options?.linkedPathsOnly) {
    for (const { file } of linkedSources) {
      const data = parsed.dataFor ? parsed.dataFor(file) : file?.data;
      if (!data) continue;
      await record('embedded', typeof file.name === 'string' ? file.name : '', data, embeddedCount++);
      file.data = null;
    }
  }
  await flushRecords();
  parsed.check?.();
  await send({ type: 'result', protocolVersion: PSD_RECORD_PROTOCOL_VERSION,
    metadataCount, metadataUnits, entryCount, embeddedCount, sourceIdentity, sourceDigest });
}

function startAddFilesPsdWorker(port = getParentPort(), options = {}) {
  if (!port || typeof port.on !== 'function' || typeof port.postMessage !== 'function') {
    throw new Error('Add Files PSD worker requires a parent port');
  }
  const exit = typeof options.exit === 'function' ? options.exit : code => process.exit(code);
  const maxRequests = Number.isInteger(options.maxPooledRequests) && options.maxPooledRequests > 0
    ? options.maxPooledRequests
    : MAX_POOLED_PSD_REQUESTS;
  const maxRssBytes = Number.isInteger(options.maxPooledRssBytes) && options.maxPooledRssBytes > 0
    ? options.maxPooledRssBytes
    : MAX_POOLED_RSS_BYTES;
  const idleTimeoutMs = Number.isInteger(options.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? options.idleTimeoutMs
    : POOLED_IDLE_TIMEOUT_MS;
  let started = false;
  let finished = false;
  let sessionId;
  let seq = 0;
  let pending = null;
  let requestCount = 0;
  let idleTimer = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const scheduleIdleExit = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!finished && !started) {
        finished = true;
        exit(0);
      }
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  const fail = () => {
    if (finished) return;
    clearIdleTimer();
    finished = true;
    const waiting = pending;
    pending = null;
    waiting?.reject(new Error('asset_baseline_psd_worker_failed'));
    try { port.postMessage({ type: 'error', sessionId, error: 'asset_baseline_psd_worker_failed' }); } catch (_) {}
    setImmediate(() => exit(0));
  };
  // Serialize synchronously and retain only the ACK resolver, never the message.
  const send = payload => new Promise((resolve, reject) => {
    if (finished || pending || !Number.isSafeInteger(seq)) return reject(new Error('asset_baseline_psd_worker_failed'));
    const currentSeq = seq++;
    pending = { seq: currentSeq, resolve, reject };
    try { port.postMessage({ ...payload, sessionId, seq: currentSeq }); }
    catch (_) { fail(); }
  });
  port.on('message', event => {
    const message = event && Object.prototype.hasOwnProperty.call(event, 'data') ? event.data : event;
    if (finished || !message) return;
    if (started) {
      if (message.sessionId !== sessionId) return;
      if (message.type !== 'ack' || !pending || message.seq !== pending.seq) return fail();
      const waiting = pending;
      pending = null;
      waiting.resolve();
      return;
    }
    if (message.type === 'shutdown') {
      clearIdleTimer();
      finished = true;
      setImmediate(() => exit(0));
      return;
    }
    if (message.type !== 'parse' || typeof message.filePath !== 'string' || typeof message.sessionId !== 'string') return fail();
    clearIdleTimer();
    started = true;
    sessionId = message.sessionId;
    seq = 0;
    pending = null;
    const pooled = message.pooled === true;
    Promise.resolve().then(() => (options.parse || parseWorkerPsd)(message.filePath))
      .then(async parsed => {
        try { await sendPsdRecords(parsed, send, { batchRecords: true }); }
        finally { parsed.close?.(); }
      })
      .then(() => {
        if (finished) return;
        requestCount += 1;
        const rss = typeof process.memoryUsage === 'function' ? process.memoryUsage().rss : Infinity;
        const keepAlive = pooled
          && requestCount < maxRequests
          && rss <= maxRssBytes;
        if (keepAlive) {
          const completedSessionId = sessionId;
          started = false;
          sessionId = undefined;
          seq = 0;
          pending = null;
          scheduleIdleExit();
          try {
            port.postMessage({ type: 'session-idle', sessionId: completedSessionId });
          } catch (_) {
            clearIdleTimer();
            finished = true;
            setImmediate(() => exit(0));
          }
          return;
        }
        finished = true;
        setImmediate(() => exit(0));
      }, fail);
  });
}

if (process.parentPort || (typeof process.send === 'function' && process.argv[1] === __filename)) {
  startAddFilesPsdWorker();
}

module.exports = {
  MAX_PARSE_FILE_SIZE,
  getSourceIdentity,
  getParentPort,
  parsePsd,
  parseWorkerPsd,
  readNativePsd,
  extractNativePsdSlice,
  nativePsdAvailable,
  canFallbackNativePsd,
  checkPsdFallback,
  isDeterministicPsdParseError,
  resolvePsdLink,
  resolveFallbackLinks,
  matchesPsdIdentity,
  inspectPsdLinkFraming,
  CHUNK_BYTES,
  TEXT_UNITS,
  sendPsdRecords,
  startAddFilesPsdWorker,
};
