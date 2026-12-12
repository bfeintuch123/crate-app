'use strict';

// Keynote .iwa decoding, Data/ media filtering, and .key directory-bundle access.
//
// An .iwa file is a run of chunks, each `00 <3-byte LE length> <raw Snappy block>`
// (no stream identifier and no CRC, unlike standard Snappy framing). The joined
// output is a run of objects: `varint length, TSP.ArchiveInfo, payloads`. Only the
// few fields needed to answer "which Data/ files does the document still use"
// are read; everything else is skipped by wire type.
//
// Decoding never throws for bad input. A result with `valid: false` means "fall
// back to the unfiltered Data/ listing and raw scan", never "no media".

const fs = require('fs');
const path = require('path');
const { captureDirectoryBundleIdentity, openVerifiedBundleFile } = require('./package-safety');

const MEBIBYTE = 1024 * 1024;
const METADATA_ENTRY = 'Index/Metadata.iwa';

const IWA_LIMITS = Object.freeze({
  maxCompressedBytes: 16 * MEBIBYTE,
  maxUncompressedBytes: 64 * MEBIBYTE,
  maxTotalUncompressedBytes: 256 * MEBIBYTE,
  maxChunks: 16384,
  // A Snappy copy emits at most 64 bytes from 3, so honest blocks stay below 22.
  maxExpansionRatio: 22,
  maxArchives: 25000,
  maxMessages: 1000000,
  maxReferences: 1000000,
  maxDepth: 8,
});

// Message types, stable across the published Keynote 10.2 to 14.5 registries.
const TYPE_PACKAGE_METADATA = 11006; // TSP.PackageMetadata
const TYPE_MOVIE = 3007; // TSD.MovieArchive

class IwaDecodeError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function fail(reason) {
  throw new IwaDecodeError(reason);
}

// Returns a Number. Values above 2^53 lose precision, which only matters for
// fields Crate skips; ids and lengths go through asCount().
function readVarint(cursor, end) {
  let value = 0;
  let scale = 1;
  for (let count = 0; count < 10; count += 1) {
    if (cursor.pos >= end) fail('truncated');
    const byte = cursor.buf[cursor.pos++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return value;
    scale *= 128;
  }
  return fail('malformed_varint');
}

function asCount(value) {
  return Number.isSafeInteger(value) ? value : fail('malformed_varint');
}

// --- Snappy -----------------------------------------------------------------

function decompressSnappyBlock(input, start, end, output, outputStart, outputEnd) {
  let pos = start;
  let out = outputStart;
  while (pos < end) {
    const tag = input[pos++];
    const kind = tag & 3;
    let length;
    let offset = 0;
    if (kind === 0) {
      length = tag >> 2;
      if (length >= 60) {
        const extra = length - 59;
        if (pos + extra > end) fail('truncated');
        length = input.readUIntLE(pos, extra);
        pos += extra;
      }
      length += 1;
      if (pos + length > end) fail('truncated');
      if (out + length > outputEnd) fail('snappy_overflow');
      input.copy(output, out, pos, pos + length);
      pos += length;
      out += length;
      continue;
    }
    const width = kind === 3 ? 4 : kind;
    if (pos + width > end) fail('truncated');
    if (kind === 1) {
      length = ((tag >> 2) & 7) + 4;
      offset = ((tag >> 5) << 8) | input[pos];
    } else {
      length = (tag >> 2) + 1;
      offset = input.readUIntLE(pos, width);
    }
    pos += width;
    if (offset === 0 || offset > out - outputStart) fail('snappy_bad_offset');
    if (out + length > outputEnd) fail('snappy_overflow');
    // Byte by byte: a copy may overlap the bytes it is producing.
    for (const stop = out + length; out < stop; out += 1) output[out] = output[out - offset];
  }
  if (out !== outputEnd) fail('snappy_length_mismatch');
}

function decompressIwa(input, limits) {
  if (!Buffer.isBuffer(input) || input.length === 0) fail('empty');
  if (input.length > limits.maxCompressedBytes) fail('compressed_limit');

  // Size every chunk before allocating, so a lying header costs nothing.
  const chunks = [];
  let total = 0;
  for (let pos = 0; pos < input.length;) {
    if (chunks.length >= limits.maxChunks) fail('chunk_limit');
    if (input.length - pos < 4) fail('truncated');
    if (input[pos] !== 0) fail('unknown_chunk_type');
    const length = input.readUIntLE(pos + 1, 3);
    const end = pos + 4 + length;
    if (length === 0 || end > input.length) fail('truncated');
    const cursor = { buf: input, pos: pos + 4 };
    const size = asCount(readVarint(cursor, end));
    if (size > length * limits.maxExpansionRatio) fail('expansion_limit');
    total += size;
    if (total > limits.maxUncompressedBytes) fail('uncompressed_limit');
    chunks.push({ start: cursor.pos, end, size });
    pos = end;
  }

  const output = Buffer.allocUnsafe(total);
  let out = 0;
  for (const chunk of chunks) {
    decompressSnappyBlock(input, chunk.start, chunk.end, output, out, out + chunk.size);
    out += chunk.size;
  }
  return output;
}

// --- Protobuf ---------------------------------------------------------------

// Calls visit(field, wireType, value, start, end) for each field. Length-delimited
// fields pass their range; varints pass their value. Groups never occur in iWork
// schemas, so they are refused rather than followed.
function readMessage(context, start, end, depth, visit) {
  if (depth > context.limits.maxDepth) fail('depth_limit');
  if ((context.messages += 1) > context.limits.maxMessages) fail('message_limit');
  const cursor = { buf: context.buf, pos: start };
  while (cursor.pos < end) {
    const key = readVarint(cursor, end);
    const wireType = key % 8;
    const field = Math.floor(key / 8);
    if (field < 1 || field > 0x1fffffff) fail('malformed_field');
    if (wireType === 0) {
      visit(field, 0, readVarint(cursor, end));
      continue;
    }
    const size = wireType === 2 ? asCount(readVarint(cursor, end))
      : wireType === 1 ? 8 : wireType === 5 ? 4 : fail('malformed_wire_type');
    const from = cursor.pos;
    if (size > end - from) fail('truncated');
    cursor.pos = from + size;
    visit(field, wireType, null, from, cursor.pos);
  }
}

function addId(limits, ids, value) {
  ids.add(asCount(value));
  if (ids.size > limits.maxReferences) fail('reference_limit');
}

// A repeated uint64, packed or not.
function readIds(context, wireType, value, start, end, ids) {
  if (wireType === 0) addId(context.limits, ids, value);
  else if (wireType === 2) {
    const cursor = { buf: context.buf, pos: start };
    while (cursor.pos < end) addId(context.limits, ids, readVarint(cursor, end));
  } else fail('malformed_wire_type');
}

function readText(context, wireType, start, end) {
  if (wireType !== 2) fail('malformed_wire_type');
  return context.buf.toString('utf8', start, end);
}

function requireMessage(wireType) {
  if (wireType !== 2) fail('malformed_wire_type');
}

// MessageInfo { type = 1; length = 3; field_infos = 4 { data_references = 5 }; data_references = 6 }
function readMessageInfo(context, start, end, dataIds) {
  const info = { type: null, length: null };
  readMessage(context, start, end, 2, (field, wireType, value, from, to) => {
    if (field === 1 && wireType === 0) info.type = value;
    else if (field === 3 && wireType === 0) info.length = asCount(value);
    else if (field === 6) readIds(context, wireType, value, from, to, dataIds);
    else if (field === 4) {
      requireMessage(wireType);
      readMessage(context, from, to, 3, (nested, nestedWire, id, idsFrom, idsTo) => {
        if (nested === 5) readIds(context, nestedWire, id, idsFrom, idsTo, dataIds);
      });
    }
  });
  if (info.type === null || info.length === null) fail('malformed_archive');
  return info;
}

// PackageMetadata { components = 3, versioned_components = 11 { data_references = 7 { data_identifier = 1 } }; datas = 4 }
// DataInfo { identifier = 1; preferred_file_name = 3; file_name = 4 }
// Appends to `datas`, which all of a file's metadata payloads share.
function readPackageMetadata(context, start, end, dataIds, datas) {
  readMessage(context, start, end, 1, (field, wireType, _value, from, to) => {
    if (field === 4) {
      requireMessage(wireType);
      const data = { id: null, preferred: '', name: '' };
      readMessage(context, from, to, 2, (nested, nestedWire, value, textFrom, textTo) => {
        if (nested === 1 && nestedWire === 0) data.id = asCount(value);
        else if (nested === 3) data.preferred = readText(context, nestedWire, textFrom, textTo);
        else if (nested === 4) data.name = readText(context, nestedWire, textFrom, textTo);
      });
      if (data.id === null) fail('malformed_metadata');
      datas.push({ id: data.id, fileName: data.name || data.preferred });
    } else if (field === 3 || field === 11) {
      requireMessage(wireType);
      readMessage(context, from, to, 2, (nested, nestedWire, _nestedValue, refFrom, refTo) => {
        if (nested !== 7) return;
        requireMessage(nestedWire);
        // An unreadable reference must not pass for an absent one: its data would look orphaned.
        let hasId = false;
        readMessage(context, refFrom, refTo, 3, (leaf, leafWire, id) => {
          if (leaf !== 1) return;
          if (leafWire !== 0) fail('malformed_metadata');
          addId(context.limits, dataIds, id);
          hasId = true;
        });
        if (!hasId) fail('malformed_metadata');
      });
    }
  });
}

/**
 * Decode one .iwa file.
 *
 * @returns {{valid: true, uncompressedBytes: number, objects: number,
 *   dataIds: Set<number>, datas: Array<{id: number, fileName: string}>|null,
 *   movieUrls: string[]}|{valid: false, reason: string}}
 *   `datas` is null unless the file holds the package metadata object.
 */
function decodeIwa(input, options = {}) {
  const limits = { ...IWA_LIMITS, ...options };
  try {
    const buf = decompressIwa(input, limits);
    const context = { buf, limits, messages: 0 };
    const dataIds = new Set();
    const movieUrls = [];
    let datas = null;
    let objects = 0;
    const cursor = { buf, pos: 0 };
    while (cursor.pos < buf.length) {
      const infoLength = asCount(readVarint(cursor, buf.length));
      const infoStart = cursor.pos;
      if (infoLength === 0 || infoLength > buf.length - infoStart) fail('malformed_archive');
      cursor.pos += infoLength;
      const payloads = [];
      // ArchiveInfo { identifier = 1; message_infos = 2 }
      readMessage(context, infoStart, cursor.pos, 1, (field, wireType, _value, from, to) => {
        if (field !== 2) return;
        requireMessage(wireType);
        payloads.push(readMessageInfo(context, from, to, dataIds));
      });
      for (const payload of payloads) {
        const start = cursor.pos;
        if (payload.length > buf.length - start) fail('truncated');
        cursor.pos += payload.length;
        if (payload.type === TYPE_PACKAGE_METADATA) {
          datas = datas || [];
          readPackageMetadata(context, start, cursor.pos, dataIds, datas);
        } else if (payload.type === TYPE_MOVIE) {
          readMessage(context, start, cursor.pos, 1, (field, wireType, _value, from, to) => {
            // MovieArchive { movieRemoteURL = 17 }
            if (field === 17 && to > from) movieUrls.push(readText(context, wireType, from, to));
          });
        }
      }
      objects += 1;
    }
    if (objects === 0) fail('empty');
    return { valid: true, uncompressedBytes: buf.length, objects, dataIds, datas, movieUrls };
  } catch (error) {
    if (error instanceof IwaDecodeError) return { valid: false, reason: error.reason };
    throw error;
  }
}

function normalizeDataPath(entryPath) {
  return String(entryPath || '').normalize('NFC');
}

/**
 * Find the Data/ files a document still uses, from its Index .iwa files.
 *
 * Pass every Index .iwa entry: references are the union of the package metadata's
 * per-component lists and each object's own list. One undecodable entry makes the
 * whole result invalid, because its missing references would look like orphans.
 *
 * Paths may include theme resources that live in the Keynote app, not in Data/.
 *
 * @param {Iterable<{path: string, data: Buffer}>} entries - May be lazy.
 * @returns {{valid: true, activeDataPaths: string[], orphanedDataPaths: string[],
 *   externalMovies: string[]}|{valid: false, reason: string, entry: string|null}}
 */
function scanKeynoteIwa(entries, options = {}) {
  const limits = { ...IWA_LIMITS, ...options };
  const invalid = (reason, entry = null) => ({ valid: false, reason, entry });
  const dataIds = new Set();
  const movies = new Set();
  let datas = null;
  let archives = 0;
  let totalBytes = 0;

  for (const entry of entries) {
    if ((archives += 1) > limits.maxArchives) return invalid('archive_limit');
    const decoded = decodeIwa(entry.data, limits);
    if (!decoded.valid) return invalid(decoded.reason, entry.path);
    totalBytes += decoded.uncompressedBytes;
    if (totalBytes > limits.maxTotalUncompressedBytes) return invalid('total_uncompressed_limit', entry.path);
    for (const id of decoded.dataIds) dataIds.add(id);
    if (dataIds.size > limits.maxReferences) return invalid('reference_limit', entry.path);
    for (const url of decoded.movieUrls) movies.add(url);
    if (entry.path === METADATA_ENTRY) datas = decoded.datas;
  }
  if (!datas) return invalid('metadata_missing', METADATA_ENTRY);

  const active = new Set();
  const orphaned = new Set();
  const known = new Set();
  for (const data of datas) {
    known.add(data.id);
    if (!data.fileName) continue;
    (dataIds.has(data.id) ? active : orphaned).add(normalizeDataPath(`Data/${data.fileName}`));
  }
  // References and the data table must describe the same document.
  for (const id of dataIds) if (!known.has(id)) return invalid('unresolved_data_reference', METADATA_ENTRY);
  if (datas.length > 0 && dataIds.size === 0) return invalid('no_data_references', METADATA_ENTRY);
  for (const dataPath of active) orphaned.delete(dataPath);
  return {
    valid: true,
    activeDataPaths: [...active],
    orphanedDataPaths: [...orphaned],
    externalMovies: [...movies],
  };
}

/**
 * Drop orphaned Data/ paths. Without a valid scan every path is returned, so a
 * caller can apply this unconditionally and keep its existing behaviour.
 *
 * Keynote writes UTF-8 entry names without the ZIP UTF-8 flag, so a reader may
 * return them garbled. A non-ASCII name the metadata does not list is kept.
 */
function filterActiveKeynoteDataPaths(entryPaths, scan) {
  if (!scan || scan.valid !== true) return [...entryPaths];
  const active = new Set(scan.activeDataPaths);
  const orphaned = new Set(scan.orphanedDataPaths);
  return [...entryPaths].filter(entryPath => {
    const name = normalizeDataPath(entryPath);
    if (!name.startsWith('Data/') || active.has(name)) return true;
    return !orphaned.has(name) && /[^\x20-\x7e]/.test(name);
  });
}

// --- Data/ filename rules ---------------------------------------------------

// Keynote's own slide thumbnails (st-) and theme images (mt-, bg-, tx-). JPEGs
// keep the loose hex form Crate has always matched. PNG and PDF require the full
// UUID Keynote writes, so a designer's "bg-1.png" is not mistaken for one.
const KEYNOTE_INTERNAL_JPEG = /^(?:st|mt|bg|tx)-[0-9a-f-]+\.jpe?g$/i;
const KEYNOTE_INTERNAL_UUID_ASSET =
  /^(?:st|mt|bg|tx)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-\d+)?\.(?:jpe?g|png|pdf)$/i;
const KEYNOTE_SMALL_VARIANT = /-small(-\d{3,6})?\.[a-z0-9]{2,5}$/i;

function isKeynoteInternalMediaName(name) {
  const base = path.basename(String(name || ''));
  return KEYNOTE_INTERNAL_JPEG.test(base) || KEYNOTE_INTERNAL_UUID_ASSET.test(base) ||
    KEYNOTE_SMALL_VARIANT.test(base);
}

// "clip-9073.mp4" -> "clip.mp4"
function stripKeynoteNumericSuffix(name) {
  return String(name || '').replace(/-\d{3,6}(\.[a-z0-9]{2,5})$/i, '$1');
}

// "photo-small-9073.jpeg" -> "photo.jpeg", for matching against an original.
function stripKeynoteVariantSuffix(name) {
  return stripKeynoteNumericSuffix(name).replace(/-small(\.[a-z0-9]{2,5})$/i, '$1');
}

// --- .key directory bundles -------------------------------------------------

function isKeynotePath(filePath) {
  return path.extname(filePath).toLowerCase() === '.key';
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

/**
 * Is this path a .key directory bundle with real Index/ and Data/ folders?
 * `index_zip_layout` marks the package form that keeps its .iwa files inside
 * Index.zip; reading that needs a ZIP reader, so it is not treated as a bundle here.
 */
function detectKeynoteDirectoryBundle(bundlePath) {
  if (typeof bundlePath !== 'string' || !bundlePath || bundlePath.includes('\0') || !isKeynotePath(bundlePath)) {
    return { isBundle: false, reason: 'not_key_path' };
  }
  const root = path.resolve(bundlePath);
  // lstat, so a symlink fails isDirectory() rather than being followed.
  const isRealDirectory = target => Boolean(lstatOrNull(target)?.isDirectory());
  if (!isRealDirectory(root)) return { isBundle: false, reason: 'not_directory' };
  if (!isRealDirectory(path.join(root, 'Index'))) {
    const indexZip = lstatOrNull(path.join(root, 'Index.zip'));
    return { isBundle: false, reason: indexZip?.isFile() ? 'index_zip_layout' : 'missing_index' };
  }
  if (!isRealDirectory(path.join(root, 'Data'))) return { isBundle: false, reason: 'missing_data' };
  return { isBundle: true, reason: null };
}

/**
 * List a bundle's .iwa and Data/ files. Throws if the bundle contains a symlink
 * or special file anywhere, or exceeds the package-safety bundle limits.
 * Keep `identity` to check later that the bundle has not changed.
 */
function listKeynoteDirectoryBundle(bundlePath, limits = {}) {
  const detected = detectKeynoteDirectoryBundle(bundlePath);
  if (!detected.isBundle) throw new Error(`Not a Keynote directory bundle (${detected.reason})`);
  const identity = captureDirectoryBundleIdentity(bundlePath, limits);
  const files = identity.entries.filter(entry => entry.kind === 'file');
  return {
    root: identity.root,
    identity,
    iwaEntries: files.filter(entry => /^Index\/.+\.iwa$/i.test(entry.relPath)),
    dataEntries: files.filter(entry => entry.relPath.startsWith('Data/')),
  };
}

/** Read one listed file, refusing it if it is no longer the file that was listed. */
function readKeynoteBundleEntry(bundle, entry, maxBytes = IWA_LIMITS.maxCompressedBytes) {
  if (!bundle.identity.entries.includes(entry) || entry.kind !== 'file') {
    throw new Error('Keynote bundle entry was not listed');
  }
  if (entry.size > maxBytes) throw new Error('Keynote bundle entry is too large');
  const fd = openVerifiedBundleFile(bundle.identity, entry);
  try {
    const data = Buffer.alloc(entry.size);
    let offset = 0;
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (read === 0) throw new Error('Keynote bundle entry changed while reading');
      offset += read;
    }
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Map a path at or below a .key bundle to the bundle's root, or null. The
 * outermost matching folder wins. Pass `isBundle` to decide without the disk,
 * for example for a file event that arrives while the bundle is being replaced.
 */
function findKeynoteBundleRoot(filePath, options = {}) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return null;
  const isBundle = options.isBundle || (candidate => detectKeynoteDirectoryBundle(candidate).isBundle);
  const resolved = path.resolve(filePath);
  let current = path.parse(resolved).root;
  for (const part of path.relative(current, resolved).split(path.sep)) {
    current = path.join(current, part);
    if (isKeynotePath(current) && isBundle(current)) return current;
  }
  return null;
}

module.exports = {
  IWA_LIMITS,
  decodeIwa,
  scanKeynoteIwa,
  filterActiveKeynoteDataPaths,
  isKeynoteInternalMediaName,
  stripKeynoteNumericSuffix,
  stripKeynoteVariantSuffix,
  detectKeynoteDirectoryBundle,
  listKeynoteDirectoryBundle,
  readKeynoteBundleEntry,
  findKeynoteBundleRoot,
};
