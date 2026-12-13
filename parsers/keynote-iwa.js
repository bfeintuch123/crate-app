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
const { promisify } = require('util');
const crypto = require('crypto');
const {
  captureDirectoryBundleIdentity,
  drainSteps,
  isSameDirectoryBundleIdentity,
  openVerifiedBundleFile,
} = require('./package-safety');
const { ADMISSION_LIMITS } = require('./admission-budgets');
const { openZipArchiveAsync } = require('./zip-reader');

const readAsync = promisify(fs.read);

const MEBIBYTE = 1024 * 1024;
const METADATA_ENTRY = 'Index/Metadata.iwa';
const INDEX_ZIP_ENTRY = 'Index.zip';
const INDEX_IWA_PATTERN = /^Index\/.+\.iwa$/i;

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
  // The Index.zip of a package that keeps its .iwa files zipped. Held in memory.
  maxIndexZipBytes: 64 * MEBIBYTE,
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

// Yields between chunks (at most 64 KiB of output each in files Keynote writes).
function* decompressIwa(input, limits) {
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
    yield;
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

// Decoding is CPU work on the caller's thread. The steps let the same code run
// to completion (drainSteps) or give the event loop a turn every few milliseconds
// (drainCooperatively), so a cap-sized file cannot freeze Crate's window.
const COOPERATIVE_SLICE_MS = 8;

// Returns a function that gives a promise to wait for once a slice is used up.
function createCooperativeTurn() {
  let started = Date.now();
  return () => (Date.now() - started < COOPERATIVE_SLICE_MS ? null
    : new Promise(resolve => setImmediate(() => { started = Date.now(); resolve(); })));
}

async function drainCooperatively(steps, turn = createCooperativeTurn()) {
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    const pause = turn();
    if (pause) await pause;
  }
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
  return drainSteps(decodeIwaSteps(input, options));
}

// `onDecoded` receives the decompressed bytes of a file before they are parsed.
function* decodeIwaSteps(input, options = {}, onDecoded = null) {
  const limits = { ...IWA_LIMITS, ...options };
  try {
    const buf = yield* decompressIwa(input, limits);
    if (onDecoded) yield* onDecoded(buf);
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
            if (field !== 17 || to <= from) return;
            if (movieUrls.length >= limits.maxReferences) fail('reference_limit');
            movieUrls.push(readText(context, wireType, from, to));
          });
        }
      }
      objects += 1;
      yield;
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
  const scan = createIwaScan(options);
  for (const entry of entries) {
    if (!scan.admit()) break;
    if (!scan.add(entry.path, decodeIwa(entry.data, scan.limits))) break;
  }
  return scan.finish();
}

function createIwaScan(options) {
  const limits = { ...IWA_LIMITS, ...options };
  const dataIds = new Set();
  const movies = new Set();
  let failure = null;
  let datas = null;
  let archives = 0;
  let totalBytes = 0;
  const invalid = (reason, entry = null) => {
    failure = { valid: false, reason, entry };
    return false;
  };

  return {
    limits,
    invalid,
    // Call before decoding each file.
    admit: () => ((archives += 1) > limits.maxArchives ? invalid('archive_limit') : true),
    add(entryPath, decoded) {
      if (!decoded.valid) return invalid(decoded.reason, entryPath);
      totalBytes += decoded.uncompressedBytes;
      if (totalBytes > limits.maxTotalUncompressedBytes) return invalid('total_uncompressed_limit', entryPath);
      for (const id of decoded.dataIds) dataIds.add(id);
      if (dataIds.size > limits.maxReferences) return invalid('reference_limit', entryPath);
      for (const url of decoded.movieUrls) movies.add(url);
      if (movies.size > limits.maxReferences) return invalid('reference_limit', entryPath);
      if (entryPath === METADATA_ENTRY) datas = decoded.datas;
      return true;
    },
    finish() {
      if (failure) return failure;
      const refuse = (...args) => { invalid(...args); return failure; };
      if (!datas) return refuse('metadata_missing', METADATA_ENTRY);

      const active = new Set();
      const orphaned = new Set();
      const known = new Set();
      for (const data of datas) {
        known.add(data.id);
        if (!data.fileName) continue;
        (dataIds.has(data.id) ? active : orphaned).add(normalizeDataPath(`Data/${data.fileName}`));
      }
      // References and the data table must describe the same document.
      for (const id of dataIds) if (!known.has(id)) return refuse('unresolved_data_reference', METADATA_ENTRY);
      if (datas.length > 0 && dataIds.size === 0) return refuse('no_data_references', METADATA_ENTRY);
      for (const dataPath of active) orphaned.delete(dataPath);
      return {
        valid: true,
        activeDataPaths: [...active],
        orphanedDataPaths: [...orphaned],
        externalMovies: [...movies],
      };
    },
  };
}

/**
 * scanKeynoteIwa for an open archive: one from zip-reader, or a directory bundle
 * from openKeynoteBundleArchive. Reads `Index/*.iwa`, or the same files inside
 * `Index.zip`, within the limits, and yields to the event loop while decoding.
 *
 * A file that is missing, corrupt, over a limit or listed twice makes the result
 * invalid, so the caller keeps its unfiltered behaviour. Nothing here depends on
 * time, so the same document always gives the same answer. A directory bundle
 * that changes while it is read is an error, not a fallback.
 */
async function scanKeynoteArchive(archive, options = {}) {
  const { onDecoded = null, ...limitOptions } = options;
  const scan = createIwaScan(limitOptions);
  const turn = createCooperativeTurn();
  const readEntry = (source, entry, maxOutputBytes) => (source.readEntryAsync
    ? source.readEntryAsync(entry, { maxOutputBytes })
    : source.readEntry(entry, { maxOutputBytes }));

  const addIndexFiles = async source => {
    const files = source.entries.filter(entry => INDEX_IWA_PATTERN.test(entry.path));
    if (!files.some(entry => entry.path === METADATA_ENTRY)) return scan.invalid('metadata_missing', METADATA_ENTRY);
    // Metadata first: a document whose metadata is unreadable then costs one file.
    files.sort((left, right) => Number(right.path === METADATA_ENTRY) - Number(left.path === METADATA_ENTRY));
    for (const entry of files) {
      if (source.hasAmbiguousPath(entry.path)) return scan.invalid('ambiguous_entry', entry.path);
      if (entry.size > scan.limits.maxCompressedBytes) return scan.invalid('compressed_limit', entry.path);
      if (!scan.admit()) return false;
      const data = await readEntry(source, entry, scan.limits.maxCompressedBytes);
      const decoded = await drainCooperatively(decodeIwaSteps(data, scan.limits, onDecoded), turn);
      if (!scan.add(entry.path, decoded)) return false;
    }
    return true;
  };

  if (!archive) {
    scan.invalid('no_archive');
    return scan.finish();
  }
  let nested = null;
  try {
    if (archive.entries.some(entry => INDEX_IWA_PATTERN.test(entry.path))) {
      await addIndexFiles(archive);
      return scan.finish();
    }
    const indexZip = archive.entries.find(entry => entry.path === INDEX_ZIP_ENTRY);
    if (!indexZip) {
      scan.invalid('metadata_missing', METADATA_ENTRY);
    } else if (archive.hasAmbiguousPath(INDEX_ZIP_ENTRY)) {
      scan.invalid('ambiguous_entry', INDEX_ZIP_ENTRY);
    } else if (indexZip.size > scan.limits.maxIndexZipBytes) {
      scan.invalid('index_zip_limit', INDEX_ZIP_ENTRY);
    } else {
      const sourceBuffer = await readEntry(archive, indexZip, scan.limits.maxIndexZipBytes);
      nested = await openNestedIndexZip(sourceBuffer, scan.limits);
      if (nested) await addIndexFiles(nested);
      else scan.invalid('index_zip_unreadable', INDEX_ZIP_ENTRY);
    }
  } catch (error) {
    if (archive.bundle || isKeynoteReadFailure(error)) throw error;
    scan.invalid('unreadable_entry');
  } finally {
    if (nested) await nested.close();
  }
  return scan.finish();
}

// A corrupt document permits a raw fallback. A failed read cannot establish
// that the document contains no links, even if a later raw read succeeds.
function isKeynoteReadFailure(error) {
  return !!error?.syscall || error?.code === 'EIO' || error?.message === 'zip_unexpected_eof' ||
    error?.code === 'zip_unexpected_eof' || error?.code === 'keynote_source_unreadable';
}

async function openNestedIndexZip(sourceBuffer, limits) {
  try {
    const nested = await openZipArchiveAsync(null, {
      sourceBuffer,
      maxFileBytes: limits.maxIndexZipBytes,
      maxEntries: limits.maxArchives,
      maxTotalBytes: limits.maxTotalUncompressedBytes,
      unicodePathExtra: false,
    });
    if (!nested) return null;
    // The bytes are already verified, so a bad entry is a fallback for bundles too.
    const readEntryAsync = nested.readEntryAsync.bind(nested);
    return { ...nested, readEntryAsync: (entry, readOptions) => readEntryAsync(entry, readOptions).catch(() => Buffer.alloc(0)) };
  } catch (_) {
    return null;
  }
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

/**
 * The entry paths of an open Keynote archive, without media the document no
 * longer uses, or null when that cannot be decided and nothing may be dropped.
 * It only says what is used: checking that an entry's name is unique in the
 * archive, and that its bytes are the listed ones, stays with the caller.
 */
async function findKeynoteEntriesInUse(archive) {
  const scan = await scanKeynoteArchive(archive);
  return scan.valid ? new Set(filterActiveKeynoteDataPaths(archive.entries.map(entry => entry.path), scan)) : null;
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
 * Index.zip; isKeynoteDirectoryBundle accepts both.
 *
 * Never throws. A path that cannot be checked (EACCES, ELOOP, ENAMETOOLONG, EIO)
 * is `unreadable` and not a bundle, so a file event for it cannot stop the watcher
 * and every reader treats it as a document it may not open.
 */
function detectKeynoteDirectoryBundle(bundlePath) {
  if (typeof bundlePath !== 'string' || !bundlePath || bundlePath.includes('\0') || !isKeynotePath(bundlePath)) {
    return { isBundle: false, reason: 'not_key_path' };
  }
  try {
    const root = path.resolve(bundlePath);
    if (!isRealDirectory(root)) return { isBundle: false, reason: 'not_directory' };
    if (!isRealDirectory(path.join(root, 'Index'))) {
      const indexZip = lstatOrNull(path.join(root, INDEX_ZIP_ENTRY));
      return { isBundle: false, reason: indexZip?.isFile() ? 'index_zip_layout' : 'missing_index' };
    }
    if (!isRealDirectory(path.join(root, 'Data'))) return { isBundle: false, reason: 'missing_data' };
    return { isBundle: true, reason: null };
  } catch (_) {
    return { isBundle: false, reason: 'unreadable' };
  }
}

// lstat, so a symlink fails isDirectory() rather than being followed.
function isRealDirectory(target) {
  return Boolean(lstatOrNull(target)?.isDirectory());
}

/** Is this a .key directory bundle in either layout: Index/ or Index.zip, with Data/? */
function isKeynoteDirectoryBundle(bundlePath) {
  const { isBundle, reason } = detectKeynoteDirectoryBundle(bundlePath);
  if (isBundle || reason !== 'index_zip_layout') return isBundle;
  try {
    return isRealDirectory(path.join(path.resolve(bundlePath), 'Data'));
  } catch (_) {
    return false;
  }
}

/**
 * List a bundle's .iwa and Data/ files. Throws if the bundle contains a symlink
 * or special file anywhere, or exceeds the package-safety bundle limits.
 * Keep `identity` to check later that the bundle has not changed. `indexZip` is
 * the Index.zip entry of a bundle that has no Index/ folder, otherwise null.
 */
function listKeynoteDirectoryBundle(bundlePath, limits = {}) {
  if (!isKeynoteDirectoryBundle(bundlePath)) {
    throw new Error(`Not a Keynote directory bundle (${detectKeynoteDirectoryBundle(bundlePath).reason || 'missing_data'})`);
  }
  const identity = captureDirectoryBundleIdentity(bundlePath, limits);
  const files = identity.entries.filter(entry => entry.kind === 'file');
  const iwaEntries = files.filter(entry => INDEX_IWA_PATTERN.test(entry.relPath));
  return {
    root: identity.root,
    identity,
    iwaEntries,
    indexZip: (!iwaEntries.length && files.find(entry => entry.relPath === INDEX_ZIP_ENTRY)) || null,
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

// A bundle as one source, in the terms Crate uses for a file: the folder's own id,
// the total size, and the newest times found inside it. Any write, addition or
// removal in the bundle moves at least one folder's or file's change time.
function describeBundleSource({ entries, totalBytes }) {
  const newest = key => Number(entries.reduce((latest, entry) => {
    const time = BigInt(entry[key]);
    return time > latest ? time : latest;
  }, 0n)) / 1e6;
  return {
    dev: Number(entries[0].dev),
    ino: Number(entries[0].ino),
    size: totalBytes,
    mtimeMs: newest('mtimeNs'),
    ctimeMs: newest('ctimeNs'),
  };
}

/** `{ dev, ino, size, mtimeMs, ctimeMs }` of a .key bundle, or null if the path is not one. */
function getKeynoteBundleSourceIdentity(bundlePath) {
  return isKeynoteDirectoryBundle(bundlePath) ? describeBundleSource(captureDirectoryBundleIdentity(bundlePath)) : null;
}

/**
 * SHA-256 over every name and byte in a .key bundle, read in chunks, with the
 * bundle's source identity. Returns null if the path is not a bundle. Throws
 * `keynote_source_too_large` past `maxBytes`, or if the bundle changes meanwhile.
 * `check` runs between chunks and may throw to stop.
 */
async function digestKeynoteBundle(bundlePath, { maxBytes = Infinity, check = () => {} } = {}) {
  if (!isKeynoteDirectoryBundle(bundlePath)) return null;
  const identity = captureDirectoryBundleIdentity(bundlePath);
  if (identity.totalBytes > maxBytes) throw sourceTooLarge();
  const digest = crypto.createHash('sha256');
  for (const entry of identity.entries) {
    digest.update(JSON.stringify([entry.relPath, entry.kind, entry.kind === 'file' ? entry.size : 0]));
    if (entry.kind !== 'file') continue;
    check();
    await forEachBundleFileChunk(identity, entry, chunk => {
      check();
      digest.update(chunk);
    });
  }
  check();
  if (!isSameDirectoryBundleIdentity(identity, captureDirectoryBundleIdentity(bundlePath))) {
    throw new Error('Directory bundle changed while it was read');
  }
  return { sourceIdentity: describeBundleSource(identity), sha256: digest.digest('hex') };
}

/**
 * Read every byte of a .key bundle, and every entry of its Index.zip, to show that
 * the document can be captured whole. Returns false if the path is not a bundle.
 * Throws as digestKeynoteBundle does, or if Index.zip is damaged.
 */
async function verifyKeynoteBundle(bundlePath, options = {}) {
  if (!isKeynoteDirectoryBundle(bundlePath)) return false;
  const { check = () => {} } = options;
  const archive = openKeynoteBundleArchive(bundlePath);
  const { identity, indexZip } = archive.bundle;
  // Also compares the bundle's identity before and after the read.
  const { sourceIdentity } = await digestKeynoteBundle(bundlePath, options);
  if (indexZip) {
    const sourceBuffer = await archive.readEntryAsync(INDEX_ZIP_ENTRY, { maxOutputBytes: IWA_LIMITS.maxIndexZipBytes });
    const nested = await openZipArchiveAsync(null, { sourceBuffer, strictLayout: true, assertActive: check });
    if (!nested) throw new Error('Keynote Index.zip is not readable');
    try {
      for (const entry of nested.entries) {
        check();
        await nested.streamEntryToHashAndWriter(entry, { writer: check });
      }
    } finally {
      await nested.close();
    }
  }
  const { dev, ino, ctimeMs } = describeBundleSource(identity);
  if (dev !== sourceIdentity.dev || ino !== sourceIdentity.ino || ctimeMs !== sourceIdentity.ctimeMs) {
    throw new Error('Directory bundle changed while it was read');
  }
  return true;
}

function sourceTooLarge() {
  return Object.assign(new Error('keynote_source_too_large'), { code: 'keynote_source_too_large' });
}

function sourceUnreadable() {
  return Object.assign(new Error('keynote_source_unreadable'), { code: 'keynote_source_unreadable' });
}

const BUNDLE_READ_CHUNK_BYTES = MEBIBYTE;

// Streams a captured file, refusing it if it is replaced or written while read.
async function forEachBundleFileChunk(identity, captured, accept) {
  const changed = () => new Error('Directory bundle changed while it was read');
  const fd = openVerifiedBundleFile(identity, captured);
  try {
    for (let position = 0; position < captured.size;) {
      // A new buffer each time: a receiver may keep the chunk.
      const buffer = Buffer.allocUnsafe(Math.min(BUNDLE_READ_CHUNK_BYTES, captured.size - position));
      const { bytesRead } = await readAsync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) throw changed();
      position += bytesRead;
      await accept(buffer.subarray(0, bytesRead));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (Number(after.size) !== captured.size || String(after.mtimeNs) !== captured.mtimeNs ||
      String(after.ctimeNs) !== captured.ctimeNs) throw changed();
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Open a .key directory bundle with the same interface as a zip-reader archive,
 * so a caller can treat both document forms alike. Returns null if the path is
 * not a bundle; throws if it is one that may not be read (see
 * listKeynoteDirectoryBundle). Entry paths are relative to the bundle, as in a
 * .key ZIP. Every read checks the file against the listing in `bundle.identity`.
 */
function openKeynoteBundleArchive(bundlePath, limits = {}) {
  if (!isKeynoteDirectoryBundle(bundlePath)) return null;
  const bundle = listKeynoteDirectoryBundle(bundlePath, limits);
  const entries = bundle.identity.entries.filter(entry => entry.kind === 'file')
    .map(captured => ({ path: captured.relPath, size: captured.size, captured }));
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  const resolveEntry = (entryOrPath, maxOutputBytes) => {
    const entry = typeof entryOrPath === 'string' ? byPath.get(entryOrPath) : entryOrPath;
    if (!entry || byPath.get(entry.path) !== entry) throw new Error('Keynote bundle entry was not listed');
    if (Number.isSafeInteger(maxOutputBytes) && entry.size > maxOutputBytes) {
      throw new Error('Keynote bundle entry is too large');
    }
    return entry.captured;
  };

  return {
    bundle,
    entries,
    hasAmbiguousPath: () => false, // names in a folder are unique
    findEntry: entryPath => byPath.get(entryPath) || null,
    readEntry(entryOrPath, { maxOutputBytes = Infinity } = {}) {
      return readKeynoteBundleEntry(bundle, resolveEntry(entryOrPath, maxOutputBytes), maxOutputBytes);
    },
    async readEntryAsync(entryOrPath, { maxOutputBytes } = {}) {
      const captured = resolveEntry(entryOrPath, maxOutputBytes);
      const data = Buffer.allocUnsafe(captured.size);
      let offset = 0;
      await forEachBundleFileChunk(bundle.identity, captured, chunk => { offset += chunk.copy(data, offset); });
      return data;
    },
    async streamEntryToHashAndWriter(entryOrPath, { maxOutputBytes, writer = null } = {}) {
      const captured = resolveEntry(entryOrPath, maxOutputBytes);
      const hash = crypto.createHash('sha256');
      await forEachBundleFileChunk(bundle.identity, captured, async chunk => {
        hash.update(chunk);
        if (writer) await writer(chunk);
      });
      const sha256 = hash.digest('hex');
      return { size: captured.size, sha256, contentFingerprint: `${captured.size}:${sha256}` };
    },
    close() {},
  };
}

/**
 * Map a path at or below a .key bundle to the bundle's root, or null. The
 * outermost matching folder wins. Pass `isBundle` to decide without the disk,
 * for example for a file event that arrives while the bundle is being replaced.
 */
function findKeynoteBundleRoot(filePath, options = {}) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return null;
  const isBundle = options.isBundle || isKeynoteDirectoryBundle;
  const resolved = path.resolve(filePath);
  let current = path.parse(resolved).root;
  for (const part of path.relative(current, resolved).split(path.sep)) {
    current = path.join(current, part);
    if (isKeynotePath(current) && isBundle(current)) return current;
  }
  return null;
}

// --- Linked file paths -------------------------------------------------------

// The asset types Crate looks for in Keynote bytes. The last alternative consumes
// a run that holds no asset path, so a later prefix in it is not scanned again.
// Such a match has no extension group.
const LINKED_PATH_PATTERN = /(?:\/Users\/|\/Volumes\/)(?:[^\x00-\x1f\x22\x27]+?\.(jpg|jpeg|png|gif|webp|svg|pdf|eps|ai|psd|tiff|tif|heic|ttf|otf|woff2|woff|mp4|mov|avi|webm)|[^\x00-\x1f\x22\x27]*?(?![^\x00-\x1f\x22\x27]))/gi;
const LINKED_PATH_SCAN_BYTES = MEBIBYTE;
// Longer than any path, so a run cut here still shows a path that spans the cut.
const LINKED_PATH_OVERLAP_BYTES = 8192;
const MAX_LINKED_PATHS = 100000;

const isPathDelimiter = byte => byte < 0x20 || byte === 0x22 || byte === 0x27;

// Finds absolute asset paths in a byte stream without holding the stream. Text is
// cut only at a byte no path can contain, so results match a scan of the whole.
function createLinkedPathScanner(found) {
  let carry = Buffer.alloc(0);
  const scanText = bytes => {
    for (const match of bytes.toString('utf8').matchAll(LINKED_PATH_PATTERN)) {
      if (!match[1]) continue;
      if (found.size >= MAX_LINKED_PATHS) throw new Error('Keynote document lists too many linked files');
      found.add(match[0]);
    }
  };
  return {
    write(chunk) {
      const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let cut = bytes.length;
      while (cut > 0 && !isPathDelimiter(bytes[cut - 1])) cut -= 1;
      if (bytes.length - cut > LINKED_PATH_SCAN_BYTES) cut = bytes.length;
      scanText(bytes.subarray(0, cut));
      const kept = cut === bytes.length && cut > 0 && !isPathDelimiter(bytes[cut - 1])
        ? Math.max(0, cut - LINKED_PATH_OVERLAP_BYTES) : cut;
      carry = Buffer.from(bytes.subarray(kept));
    },
    end() {
      scanText(carry);
      carry = Buffer.alloc(0);
    },
  };
}

function* scanDecodedBytes(buffer, found) {
  const scanner = createLinkedPathScanner(found);
  for (let at = 0; at < buffer.length; at += LINKED_PATH_SCAN_BYTES / 4) {
    scanner.write(buffer.subarray(at, at + LINKED_PATH_SCAN_BYTES / 4));
    yield;
  }
  scanner.end();
}

/**
 * Absolute /Users and /Volumes asset paths mentioned in a Keynote document, in
 * either form, read in bounded chunks.
 *
 * With valid .iwa files their decompressed text is searched, and media the
 * document no longer uses is skipped. Otherwise the raw bytes of the document are
 * searched, as Crate always has. Throws `keynote_source_too_large` past `maxBytes`,
 * and throws if any byte of the document cannot be read.
 */
async function findKeynoteLinkedPaths(filePath, { maxBytes = Infinity, ...limits } = {}) {
  if (!(maxBytes === Infinity || (Number.isSafeInteger(maxBytes) && maxBytes >= 0))) throw sourceTooLarge();
  const found = new Set();
  const withoutSelf = () => [...found].filter(linkedPath => linkedPath !== filePath);
  const scanEntries = async (archive, entries) => {
    const turn = createCooperativeTurn();
    for (const entry of entries) {
      const scanner = createLinkedPathScanner(found);
      await archive.streamEntryToHashAndWriter(entry, {
        writer: async chunk => { scanner.write(chunk); await turn(); },
      });
      scanner.end();
    }
  };
  // Media in use, and every other file except the index, which is read decoded.
  const entriesInUse = (archive, scan) => {
    const kept = new Set(filterActiveKeynoteDataPaths(archive.entries.map(entry => entry.path), scan));
    return archive.entries.filter(entry => kept.has(entry.path) && !entry.path.endsWith('/') &&
      !INDEX_IWA_PATTERN.test(entry.path) && entry.path !== INDEX_ZIP_ENTRY);
  };
  const scanOptions = { ...limits, onDecoded: buffer => scanDecodedBytes(buffer, found) };

  const bundle = openKeynoteBundleArchive(filePath);
  if (bundle) {
    if (bundle.bundle.identity.totalBytes > maxBytes) throw sourceTooLarge();
    const scan = await scanKeynoteArchive(bundle, scanOptions);
    if (!scan.valid) found.clear();
    await scanEntries(bundle, scan.valid ? entriesInUse(bundle, scan) : bundle.entries);
    return withoutSelf();
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const handle = await fs.promises.open(filePath, flags);
  try {
    const initial = await handle.stat({ bigint: true });
    if (!initial.isFile()) throw sourceUnreadable();
    const size = Number(initial.size);
    if (!Number.isSafeInteger(size) || size > maxBytes) throw sourceTooLarge();
    const finish = async () => {
      for (const stat of [await handle.stat({ bigint: true }), await fs.promises.lstat(filePath, { bigint: true })]) {
        if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino ||
          stat.size !== initial.size || stat.mtimeNs !== initial.mtimeNs || stat.ctimeNs !== initial.ctimeNs) {
          throw sourceUnreadable();
        }
      }
      return withoutSelf();
    };

    let archive = null, scanned = false;
    try {
      // The ZIP reader opens its own no-follow descriptor. Cap it at the
      // admitted size and bind its fstat before consuming any entry.
      archive = await openZipArchiveAsync(filePath, {
        maxFileBytes: Math.min(size, maxBytes, ADMISSION_LIMITS.archiveFileBytes),
      });
      if (archive) {
        const opened = archive.sourceIdentity;
        const stat = await handle.stat();
        if (!opened || opened.dev !== stat.dev || opened.ino !== stat.ino ||
          opened.size !== size || opened.mtimeMs !== stat.mtimeMs) throw sourceUnreadable();
        const scan = await scanKeynoteArchive(archive, scanOptions);
        if (scan.valid) {
          await scanEntries(archive, entriesInUse(archive, scan));
          scanned = true;
        }
      }
    } catch (error) {
      if (isKeynoteReadFailure(error)) throw error;
      // Not a ZIP Crate can read in full: search its bytes instead.
    } finally {
      if (archive) await archive.close();
    }
    if (scanned) return await finish();

    found.clear();
    const scanner = createLinkedPathScanner(found);
    const buffer = Buffer.allocUnsafe(Math.min(size, LINKED_PATH_SCAN_BYTES));
    for (let position = 0; position < size;) {
      const length = Math.min(buffer.length, size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > length) throw sourceUnreadable();
      position += bytesRead;
      scanner.write(buffer.subarray(0, bytesRead));
    }
    scanner.end();
    return await finish();
  } finally {
    await handle.close();
  }
}

module.exports = {
  IWA_LIMITS,
  decodeIwa,
  scanKeynoteIwa,
  scanKeynoteArchive,
  findKeynoteEntriesInUse,
  filterActiveKeynoteDataPaths,
  isKeynoteInternalMediaName,
  stripKeynoteNumericSuffix,
  stripKeynoteVariantSuffix,
  detectKeynoteDirectoryBundle,
  listKeynoteDirectoryBundle,
  readKeynoteBundleEntry,
  isKeynoteDirectoryBundle,
  openKeynoteBundleArchive,
  getKeynoteBundleSourceIdentity,
  digestKeynoteBundle,
  verifyKeynoteBundle,
  findKeynoteBundleRoot,
  findKeynoteLinkedPaths,
};
