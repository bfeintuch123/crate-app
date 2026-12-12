'use strict';

// Seek-based, bounded in-process ZIP reader for IDML, PPTX, and Keynote archives.
// Reads only the End-of-Central-Directory and Central Directory from an open file
// descriptor (O_NOFOLLOW) and inflates requested entries on demand with strict
// maxOutputLength and CRC-32 verification. Never loads the full archive into RAM.
//
// Two entry points share one Central Directory parser:
// - openZipArchive (synchronous; the existing parser contract), and
// - openZipArchiveAsync (non-blocking FileHandle reads, async inflation, and
//   streamEntryToHashAndWriter for single-pass CRC-32 + SHA-256 extraction).
// Both return null when the file is not a recognized single-disk ZIP container,
// so callers keep their existing fallback for unrecognized archives.

const { isUtf8 } = require('node:buffer');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const {
  ADMISSION_LIMITS,
  admissionError,
  isParserAdmissionError,
} = require('./admission-budgets');

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

const EOCD_MIN_BYTES = 22;
const EOCD_MAX_SEARCH_BYTES = 65557; // 22 + 65535 max comment length
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_MIN_BYTES = 56;
const LOCAL_HEADER_BYTES = 30;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const UNICODE_PATH_EXTRA_FIELD_ID = 0x7075;
const DEFAULT_MAX_CENTRAL_DIR_BYTES = 32 * 1024 * 1024;
const DEFAULT_STREAM_CHUNK_BYTES = 256 * 1024;
// Largest buffered entry when the caller gives no maxOutputBytes.
const DEFAULT_MAX_ENTRY_OUTPUT_BYTES = 512 * 1024 * 1024;
const SILENT_DESTROY_POLL_MS = 50;
// Below this size a thread-pool round trip costs more than inflating in place.
const INLINE_INFLATE_BYTES = 16 * 1024;
// Strict validation reads neighbouring local headers together, a few groups at
// a time.
const LOCAL_HEADER_GROUP_BYTES = 256 * 1024;
const LOCAL_HEADER_GROUP_CONCURRENCY = 4;
const O_NOFOLLOW = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
const DEFAULT_ADMISSION_MESSAGE = 'This archive is too large or complex for Crate to inspect safely.';

const inflateRawAsync = promisify(zlib.inflateRaw);

class UnsupportedZipEntryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedZipEntryError';
    this.code = 'CRATE_ZIP_UNSUPPORTED_ENTRY';
  }
}

class ZipStrictValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipStrictValidationError';
    this.code = 'CRATE_ZIP_STRICT_VALIDATION';
  }
}

function isUnsupportedZipEntryError(error) {
  return Boolean(error && error.code === 'CRATE_ZIP_UNSUPPORTED_ENTRY');
}

function isZipStrictValidationError(error) {
  return Boolean(error && error.code === 'CRATE_ZIP_STRICT_VALIDATION');
}

function updateCrc32Fallback(crcValue, buffer) {
  let crc = (crcValue ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Incremental CRC-32: updateCrc32(updateCrc32(0, a), b) === computeCrc32(a ‖ b).
function updateCrc32(crcValue, buffer) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buffer, crcValue >>> 0) >>> 0;
  }
  return updateCrc32Fallback(crcValue >>> 0, buffer);
}

function computeCrc32(buffer) {
  return updateCrc32(0, buffer);
}

function readExactSync(fd, position, length) {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error('zip_unexpected_eof');
    }
    offset += bytesRead;
  }
  return buffer;
}

async function readExactAsync(fileHandle, position, length) {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fileHandle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error('zip_unexpected_eof');
    }
    offset += bytesRead;
  }
  return buffer;
}

// The FileHandle calls this reader makes, served from bytes already in memory.
function createBufferHandle(source) {
  return {
    async stat() {
      return { size: source.length, isFile: () => true };
    },
    async read(target, offset, length, position) {
      return { bytesRead: source.copy(target, offset, position, position + length) };
    },
    async close() {},
  };
}

function readSafeUint64LE(buffer, offset) {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
}

// Returns the ZIP64 extended-information values the Central Directory record
// marked with 0xFFFFFFFF / 0xFFFF, or null when they cannot be read
// unambiguously. APPNOTE 4.5.3 orders the values (uncompressed, compressed,
// local header offset, disk start) and includes only the marked ones. Some
// writers always emit the full 24- or 28-byte block instead; such a block is
// read positionally only when every unmarked positional value equals the
// 32-bit Central Directory value, and is refused otherwise.
function parseZip64ExtraField(extra, needUncompressed, needCompressed, needOffset, needDisk = false, headerValues = null) {
  let cursor = 0;
  let found = null;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    cursor += 4;
    if (cursor + dataSize > extra.length) return null;
    if (headerId === ZIP64_EXTRA_FIELD_ID) {
      if (found) return null; // Two ZIP64 blocks are ambiguous.
      found = { start: cursor, dataSize };
    }
    cursor += dataSize;
  }
  if (!found) return null;

  const { start, dataSize } = found;
  const fieldEnd = start + dataSize;
  const neededCount = (needUncompressed ? 1 : 0) + (needCompressed ? 1 : 0) + (needOffset ? 1 : 0);
  const parsed = {};

  if (neededCount < 3 && dataSize >= 24 && headerValues) {
    const positional = {
      uncompressedSize: readSafeUint64LE(extra, start),
      compressedSize: readSafeUint64LE(extra, start + 8),
      localHeaderOffset: readSafeUint64LE(extra, start + 16),
    };
    if (
      (!needUncompressed && positional.uncompressedSize !== headerValues.uncompressedSize)
      || (!needCompressed && positional.compressedSize !== headerValues.compressedSize)
      || (!needOffset && positional.localHeaderOffset !== headerValues.localHeaderOffset)
    ) {
      return null;
    }
    if (needUncompressed) {
      if (positional.uncompressedSize === null) return null;
      parsed.uncompressedSize = positional.uncompressedSize;
    }
    if (needCompressed) {
      if (positional.compressedSize === null) return null;
      parsed.compressedSize = positional.compressedSize;
    }
    if (needOffset) {
      if (positional.localHeaderOffset === null) return null;
      parsed.localHeaderOffset = positional.localHeaderOffset;
    }
    if (needDisk) {
      if (start + 28 > fieldEnd) return null;
      parsed.diskNumberStart = extra.readUInt32LE(start + 24);
    }
    return parsed;
  }

  let fieldCursor = start;
  if (needUncompressed) {
    if (fieldCursor + 8 > fieldEnd) return null;
    parsed.uncompressedSize = readSafeUint64LE(extra, fieldCursor);
    if (parsed.uncompressedSize === null) return null;
    fieldCursor += 8;
  }
  if (needCompressed) {
    if (fieldCursor + 8 > fieldEnd) return null;
    parsed.compressedSize = readSafeUint64LE(extra, fieldCursor);
    if (parsed.compressedSize === null) return null;
    fieldCursor += 8;
  }
  if (needOffset) {
    if (fieldCursor + 8 > fieldEnd) return null;
    parsed.localHeaderOffset = readSafeUint64LE(extra, fieldCursor);
    if (parsed.localHeaderOffset === null) return null;
    fieldCursor += 8;
  }
  if (needDisk) {
    if (fieldCursor + 4 > fieldEnd) return null;
    parsed.diskNumberStart = extra.readUInt32LE(fieldCursor);
  }
  return parsed;
}

// Info-ZIP Unicode Path Extra Field (0x7075): version 1, CRC-32 of the raw
// header name, then the UTF-8 name. Used only when the CRC binds it to this
// record's raw name and the UTF-8 is valid; otherwise ignored.
function parseUnicodePathExtraField(extra, nameBytes) {
  let cursor = 0;
  let result = null;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    cursor += 4;
    if (cursor + dataSize > extra.length) return null;
    if (headerId === UNICODE_PATH_EXTRA_FIELD_ID) {
      if (result !== null) return null; // Two Unicode Path blocks are ambiguous.
      if (dataSize < 6) return null;
      const version = extra.readUInt8(cursor);
      const nameCrc = extra.readUInt32LE(cursor + 1);
      const unicodeBytes = extra.subarray(cursor + 5, cursor + dataSize);
      if (version !== 1 || nameCrc !== computeCrc32(nameBytes) || !isUtf8(unicodeBytes)) return null;
      const decoded = unicodeBytes.toString('utf8');
      if (!decoded || decoded.includes('\0')) return null;
      result = decoded;
    }
    cursor += dataSize;
  }
  return result;
}

function findEndOfCentralDirectory(tail) {
  for (let i = tail.length - EOCD_MIN_BYTES; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(i + 20);
    if (i + EOCD_MIN_BYTES + commentLength === tail.length) {
      return i;
    }
  }
  return -1;
}

function readEndOfCentralDirectory(tail, eocdOffsetInTail) {
  return {
    diskNumber: tail.readUInt16LE(eocdOffsetInTail + 4),
    cdDisk: tail.readUInt16LE(eocdOffsetInTail + 6),
    diskEntries: tail.readUInt16LE(eocdOffsetInTail + 8),
    totalEntries: tail.readUInt16LE(eocdOffsetInTail + 10),
    cdSize: tail.readUInt32LE(eocdOffsetInTail + 12),
    cdOffset: tail.readUInt32LE(eocdOffsetInTail + 16),
  };
}

function eocdNeedsZip64(eocd) {
  return (
    eocd.diskNumber === 0xffff
    || eocd.cdDisk === 0xffff
    || eocd.diskEntries === 0xffff
    || eocd.totalEntries === 0xffff
    || eocd.cdSize === 0xffffffff
    || eocd.cdOffset === 0xffffffff
  );
}

// Returns the ZIP64 EOCD offset to read, or null when the locator is invalid.
function readZip64Locator(locator, eocdFileOffset) {
  if (locator.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIGNATURE) return null;
  const zip64EocdOffset = readSafeUint64LE(locator, 8);
  const totalDisks = locator.readUInt32LE(16);
  if (
    zip64EocdOffset === null
    || totalDisks > 1
    || zip64EocdOffset + ZIP64_EOCD_MIN_BYTES > eocdFileOffset - ZIP64_LOCATOR_BYTES
  ) {
    return null;
  }
  return zip64EocdOffset;
}

// Returns updated EOCD values, null when not a ZIP64 EOCD, or throws on unsafe sizes.
function readZip64EndOfCentralDirectory(zip64Eocd, message) {
  if (zip64Eocd.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) return null;
  const values = {
    diskNumber: zip64Eocd.readUInt32LE(16),
    cdDisk: zip64Eocd.readUInt32LE(20),
    diskEntries: readSafeUint64LE(zip64Eocd, 24),
    totalEntries: readSafeUint64LE(zip64Eocd, 32),
    cdSize: readSafeUint64LE(zip64Eocd, 40),
    cdOffset: readSafeUint64LE(zip64Eocd, 48),
  };
  if (values.diskEntries === null || values.totalEntries === null || values.cdSize === null || values.cdOffset === null) {
    throw admissionError(message);
  }
  return values;
}

function finishCentralDirectoryLocation(eocd, eocdFileOffset, maxEntries, maxCentralDirBytes, message) {
  const { diskNumber, cdDisk, diskEntries, totalEntries, cdSize, cdOffset } = eocd;
  if (diskNumber !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) return null;
  if (totalEntries > maxEntries || cdSize > maxCentralDirBytes) {
    throw admissionError(message);
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdFileOffset) return null;
  return { totalEntries, cdSize, cdOffset };
}

function locateCentralDirectory(fd, fileSize, maxEntries, maxCentralDirBytes, message) {
  if (fileSize < EOCD_MIN_BYTES) return null;

  const tailLen = Math.min(fileSize, EOCD_MAX_SEARCH_BYTES);
  const tailStart = fileSize - tailLen;
  const tail = readExactSync(fd, tailStart, tailLen);
  const eocdOffsetInTail = findEndOfCentralDirectory(tail);
  if (eocdOffsetInTail < 0) return null;

  const eocdFileOffset = tailStart + eocdOffsetInTail;
  let eocd = readEndOfCentralDirectory(tail, eocdOffsetInTail);
  if (eocdNeedsZip64(eocd)) {
    if (eocdFileOffset < ZIP64_LOCATOR_BYTES) return null;
    const locator = readExactSync(fd, eocdFileOffset - ZIP64_LOCATOR_BYTES, ZIP64_LOCATOR_BYTES);
    const zip64EocdOffset = readZip64Locator(locator, eocdFileOffset);
    if (zip64EocdOffset === null) return null;
    eocd = readZip64EndOfCentralDirectory(readExactSync(fd, zip64EocdOffset, ZIP64_EOCD_MIN_BYTES), message);
    if (!eocd) return null;
  }
  return finishCentralDirectoryLocation(eocd, eocdFileOffset, maxEntries, maxCentralDirBytes, message);
}

async function locateCentralDirectoryAsync(fileHandle, fileSize, maxEntries, maxCentralDirBytes, message) {
  if (fileSize < EOCD_MIN_BYTES) return null;

  const tailLen = Math.min(fileSize, EOCD_MAX_SEARCH_BYTES);
  const tailStart = fileSize - tailLen;
  const tail = await readExactAsync(fileHandle, tailStart, tailLen);
  const eocdOffsetInTail = findEndOfCentralDirectory(tail);
  if (eocdOffsetInTail < 0) return null;

  const eocdFileOffset = tailStart + eocdOffsetInTail;
  let eocd = readEndOfCentralDirectory(tail, eocdOffsetInTail);
  if (eocdNeedsZip64(eocd)) {
    if (eocdFileOffset < ZIP64_LOCATOR_BYTES) return null;
    const locator = await readExactAsync(fileHandle, eocdFileOffset - ZIP64_LOCATOR_BYTES, ZIP64_LOCATOR_BYTES);
    const zip64EocdOffset = readZip64Locator(locator, eocdFileOffset);
    if (zip64EocdOffset === null) return null;
    eocd = readZip64EndOfCentralDirectory(
      await readExactAsync(fileHandle, zip64EocdOffset, ZIP64_EOCD_MIN_BYTES),
      message
    );
    if (!eocd) return null;
  }
  return finishCentralDirectoryLocation(eocd, eocdFileOffset, maxEntries, maxCentralDirBytes, message);
}

function rawNameKey(nameBytes) {
  return Buffer.from(nameBytes).toString('latin1');
}

// Parses every Central Directory record. Returns null when the directory is not
// a well-formed single-disk ZIP; throws ParserAdmissionError on budget overruns.
function parseCentralDirectory(cdBuffer, directory, limits) {
  const { maxEntries, maxTotalBytes, message, unicodePathExtra } = limits;
  const entries = [];
  const byPath = new Map();
  const byRawName = new Map();
  let cursor = 0;
  let totalUncompressedBytes = 0;

  for (let i = 0; i < directory.totalEntries; i += 1) {
    if (cursor + 46 > cdBuffer.length || cdBuffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      return null;
    }
    const flags = cdBuffer.readUInt16LE(cursor + 8);
    const method = cdBuffer.readUInt16LE(cursor + 10);
    const crc32 = cdBuffer.readUInt32LE(cursor + 16);
    let compressedSize = cdBuffer.readUInt32LE(cursor + 20);
    let uncompressedSize = cdBuffer.readUInt32LE(cursor + 24);
    const nameLength = cdBuffer.readUInt16LE(cursor + 28);
    const extraLength = cdBuffer.readUInt16LE(cursor + 30);
    const commentLength = cdBuffer.readUInt16LE(cursor + 32);
    let diskNumberStart = cdBuffer.readUInt16LE(cursor + 34);
    let localHeaderOffset = cdBuffer.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > cdBuffer.length) return null;

    const nameBytes = cdBuffer.subarray(cursor + 46, cursor + 46 + nameLength);
    const extraBytes = cdBuffer.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);

    const needUncompressed = uncompressedSize === 0xffffffff;
    const needCompressed = compressedSize === 0xffffffff;
    const needOffset = localHeaderOffset === 0xffffffff;
    const needDisk = diskNumberStart === 0xffff;
    if (needUncompressed || needCompressed || needOffset || needDisk) {
      const zip64 = parseZip64ExtraField(
        extraBytes,
        needUncompressed,
        needCompressed,
        needOffset,
        needDisk,
        { uncompressedSize, compressedSize, localHeaderOffset }
      );
      if (!zip64) return null;
      if (needUncompressed) uncompressedSize = zip64.uncompressedSize;
      if (needCompressed) compressedSize = zip64.compressedSize;
      if (needOffset) localHeaderOffset = zip64.localHeaderOffset;
      if (needDisk) diskNumberStart = zip64.diskNumberStart;
    }
    // Single-disk archives only: an entry that starts on another disk cannot be
    // read from this file and must not be resolved against this file's offsets.
    if (diskNumberStart !== 0) return null;

    if (
      !Number.isSafeInteger(uncompressedSize)
      || uncompressedSize < 0
      || !Number.isSafeInteger(compressedSize)
      || compressedSize < 0
      || !Number.isSafeInteger(localHeaderOffset)
      || localHeaderOffset < 0
    ) {
      throw admissionError(message);
    }

    totalUncompressedBytes += uncompressedSize;
    if (
      entries.length + 1 > maxEntries
      || uncompressedSize > maxTotalBytes
      || !Number.isSafeInteger(totalUncompressedBytes)
      || totalUncompressedBytes > maxTotalBytes
    ) {
      throw admissionError(message);
    }

    const nameValidUtf8 = isUtf8(nameBytes);
    const unicodePath = unicodePathExtra && !nameValidUtf8
      ? parseUnicodePathExtraField(extraBytes, nameBytes)
      : null;
    const entryPath = unicodePath || nameBytes.toString('utf8');
    const entry = {
      path: entryPath,
      size: uncompressedSize,
      compressedSize,
      method,
      flags,
      crc32,
      localHeaderOffset,
      nameBytes: Buffer.from(nameBytes),
      nameUtf8Flag: (flags & 0x0800) !== 0,
      nameValidUtf8,
    };
    if (unicodePathExtra) entry.unicodePath = unicodePath;
    entries.push(entry);
    const existing = byPath.get(entryPath);
    if (existing) existing.push(entry);
    else byPath.set(entryPath, [entry]);
    const rawKey = rawNameKey(nameBytes);
    const existingRaw = byRawName.get(rawKey);
    if (existingRaw) existingRaw.push(entry);
    else byRawName.set(rawKey, [entry]);

    cursor = recordEnd;
  }

  return { entries, byPath, byRawName };
}

function assertEntryReadable(entry, fileSize, entryMaxBytes, entryMessage) {
  if (Number.isSafeInteger(entryMaxBytes) && entry.size > entryMaxBytes) {
    throw admissionError(entryMessage);
  }
  if ((entry.flags & 1) !== 0) {
    throw new UnsupportedZipEntryError('zip_encrypted_entry');
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw new UnsupportedZipEntryError(`zip_unsupported_method_${entry.method}`);
  }
  if (entry.localHeaderOffset + LOCAL_HEADER_BYTES > fileSize) {
    throw new Error('zip_invalid_local_header');
  }
}

function getEntryDataOffset(entry, localHeader, fileSize) {
  if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error('zip_invalid_local_header');
  }
  const localNameLength = localHeader.readUInt16LE(26);
  const localExtraLength = localHeader.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
  if (dataOffset + entry.compressedSize > fileSize) {
    throw new Error('zip_truncated_entry');
  }
  return dataOffset;
}

function assertCompressedWithinCeiling(entry, entryMaxBytes, entryMessage) {
  if (!Number.isSafeInteger(entryMaxBytes)) return;
  if (entry.method === 0 && entry.compressedSize > entryMaxBytes) {
    throw admissionError(entryMessage);
  }
  if (entry.method === 8) {
    // Deflate fixed-Huffman incompressible overhead is ~5.5%; allow 10% + 64 KiB
    // framing headroom while strictly blocking archive-sized compressed
    // allocations before inflation.
    const maxDeflateCompressedBytes = entryMaxBytes + Math.ceil(entryMaxBytes * 0.1) + 65536;
    if (entry.compressedSize > maxDeflateCompressedBytes) {
      throw admissionError(entryMessage);
    }
  }
}

// Limits for a buffered read. Without a caller limit the entry may still not
// exceed the default, and may not inflate past the size it declares.
function resolveEntryOutputLimits(entry, requestedMaxBytes) {
  if (Number.isSafeInteger(requestedMaxBytes)) {
    return { maxBytes: requestedMaxBytes, maxOutputLength: requestedMaxBytes, declaredSizeBound: false };
  }
  return {
    maxBytes: DEFAULT_MAX_ENTRY_OUTPUT_BYTES,
    maxOutputLength: Math.max(1, Math.min(entry.size, DEFAULT_MAX_ENTRY_OUTPUT_BYTES)),
    declaredSizeBound: true,
  };
}

function outputTooLargeError(limits, entryMessage) {
  return limits.declaredSizeBound ? new Error('zip_corrupt_entry') : admissionError(entryMessage);
}

function assertInflatedEntry(output, entry, entryMaxBytes, entryMessage) {
  if (Number.isSafeInteger(entryMaxBytes) && output.length > entryMaxBytes) {
    throw admissionError(entryMessage);
  }
  if (output.length !== entry.size || computeCrc32(output) !== entry.crc32) {
    throw new Error('zip_corrupt_entry');
  }
}

function createLookupMethods(parsed) {
  const { byPath, byRawName } = parsed;
  return {
    hasAmbiguousPath(targetPath) {
      const matches = byPath.get(targetPath);
      return Boolean(matches && matches.length >= 2);
    },
    findEntry(targetPath) {
      const matches = byPath.get(targetPath);
      return matches && matches.length > 0 ? matches[0] : null;
    },
    findEntries(targetPath) {
      return byPath.get(targetPath) || [];
    },
    // Raw-name lookups disambiguate entries whose lossy UTF-8 decodings collide
    // (for example two legacy names that both decode to "photo-�.jpg").
    findEntriesByNameBytes(nameBytes) {
      if (!Buffer.isBuffer(nameBytes)) return [];
      return byRawName.get(rawNameKey(nameBytes)) || [];
    },
    findEntryByNameBytes(nameBytes) {
      if (!Buffer.isBuffer(nameBytes)) return null;
      const matches = byRawName.get(rawNameKey(nameBytes));
      return matches && matches.length === 1 ? matches[0] : null;
    },
    hasAmbiguousNameBytes(nameBytes) {
      if (!Buffer.isBuffer(nameBytes)) return false;
      const matches = byRawName.get(rawNameKey(nameBytes));
      return Boolean(matches && matches.length >= 2);
    },
  };
}

/**
 * Open a ZIP archive for seek-based, bounded in-process listing and extraction.
 *
 * Returns `null` when the file is not a recognized ZIP container (allowing
 * callers to handle legacy non-ZIP fixtures or report an inspection failure).
 * Always throws `ParserAdmissionError` when any admission limit or symlink
 * guard is violated.
 */
function openZipArchive(filePath, options = {}) {
  const {
    maxFileBytes = ADMISSION_LIMITS.archiveFileBytes,
    maxEntries = ADMISSION_LIMITS.archiveEntries,
    maxTotalBytes = ADMISSION_LIMITS.archiveUncompressedBytes,
    maxCentralDirectoryBytes = DEFAULT_MAX_CENTRAL_DIR_BYTES,
    message = DEFAULT_ADMISSION_MESSAGE,
    unicodePathExtra = false,
  } = options;

  let fd = null;
  let keepOpen = false;
  try {
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    } catch (error) {
      if (error && error.code === 'ELOOP') throw admissionError(message);
      throw error;
    }

    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > maxFileBytes) {
      throw admissionError(message);
    }
    const fileSize = stats.size;
    const directory = locateCentralDirectory(fd, fileSize, maxEntries, maxCentralDirectoryBytes, message);
    if (!directory) return null;

    const cdBuffer = readExactSync(fd, directory.cdOffset, directory.cdSize);
    const parsed = parseCentralDirectory(cdBuffer, directory, {
      maxEntries,
      maxTotalBytes,
      message,
      unicodePathExtra: unicodePathExtra === true,
    });
    if (!parsed) return null;

    let closed = false;
    const handle = {
      entries: parsed.entries,
      fileSize,
      ...createLookupMethods(parsed),
      readEntry(entryOrPath, readOptions = {}) {
        if (closed) throw new Error('zip_archive_closed');
        const entry = typeof entryOrPath === 'string' ? handle.findEntry(entryOrPath) : entryOrPath;
        if (!entry) {
          throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
        }
        const limits = resolveEntryOutputLimits(entry, readOptions.maxOutputBytes);
        const entryMaxBytes = limits.maxBytes;
        const entryMessage = readOptions.message || message;
        assertEntryReadable(entry, fileSize, entryMaxBytes, entryMessage);
        const localHeader = readExactSync(fd, entry.localHeaderOffset, LOCAL_HEADER_BYTES);
        const dataOffset = getEntryDataOffset(entry, localHeader, fileSize);
        assertCompressedWithinCeiling(entry, entryMaxBytes, entryMessage);

        const compressed = readExactSync(fd, dataOffset, entry.compressedSize);
        let output;
        if (entry.method === 0) {
          output = compressed;
        } else {
          try {
            output = zlib.inflateRawSync(compressed, { maxOutputLength: limits.maxOutputLength });
          } catch (error) {
            if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
              throw outputTooLargeError(limits, entryMessage);
            }
            throw error;
          }
        }

        assertInflatedEntry(output, entry, entryMaxBytes, entryMessage);
        return output;
      },
      close() {
        if (closed) return;
        closed = true;
        try { fs.closeSync(fd); } catch (_) {}
      },
    };

    keepOpen = true;
    return handle;
  } finally {
    if (!keepOpen && fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

// OPC part names (ECMA-376 Part 2 §9.1.1) and general archive-path safety:
// relative, forward-slash separated, no empty / dot / dot-dot segments.
function getStrictEntryNameViolation(entry) {
  if (!entry.nameValidUtf8 && !entry.unicodePath) return 'zip_strict_name_not_utf8';
  const name = entry.path;
  if (!name) return 'zip_strict_name_empty';
  if (name.includes('\0') || name.includes('\\')) return 'zip_strict_name_invalid_character';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return 'zip_strict_name_absolute';
  const isDirectory = name.endsWith('/');
  const segments = (isDirectory ? name.slice(0, -1) : name).split('/');
  for (const segment of segments) {
    if (segment === '') return 'zip_strict_name_empty_segment';
    if (segment === '.' || segment === '..') return 'zip_strict_name_traversal';
  }
  return null;
}

function strictNameCollisionKey(name) {
  return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

function validateStrictNames(parsed) {
  const seen = new Set();
  for (const entry of parsed.entries) {
    const violation = getStrictEntryNameViolation(entry);
    if (violation) throw new ZipStrictValidationError(violation);
    // "a/" and "a" are the same filesystem name.
    const key = strictNameCollisionKey(entry.path.replace(/\/$/, ''));
    if (seen.has(key)) throw new ZipStrictValidationError('zip_strict_duplicate_name');
    seen.add(key);
  }
}

// A local size of 0xFFFFFFFF defers to the local ZIP64 block. Returns the
// values the local header really states, or null when the block is missing.
async function readLocalSizes(fileHandle, extraOffset, extraLength, compressedSize, uncompressedSize) {
  const needCompressed = compressedSize === 0xffffffff;
  const needUncompressed = uncompressedSize === 0xffffffff;
  if (!needCompressed && !needUncompressed) return { compressedSize, uncompressedSize };
  const zip64 = parseZip64ExtraField(
    await readExactAsync(fileHandle, extraOffset, extraLength), needUncompressed, needCompressed, false
  );
  return zip64 && { compressedSize, uncompressedSize, ...zip64 };
}

// Groups entries whose local headers (with names, never past the archive body)
// fit in one bounded read, in file order.
function groupLocalHeaders(entries, cdOffset) {
  const groups = [];
  let group = null;
  for (const entry of [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)) {
    const start = entry.localHeaderOffset;
    if (start + LOCAL_HEADER_BYTES > cdOffset) {
      throw new ZipStrictValidationError('zip_strict_local_header_out_of_range');
    }
    const end = Math.min(start + LOCAL_HEADER_BYTES + entry.nameBytes.length, cdOffset);
    if (!group || end - group.start > LOCAL_HEADER_GROUP_BYTES) {
      group = { start, end, entries: [] };
      groups.push(group);
    }
    group.end = Math.max(group.end, end);
    group.entries.push(entry);
  }
  return groups;
}

// Local File Headers must match the Central Directory, and entries must lie
// inside the archive body without overlapping. `assertActive` may throw to stop
// the validation; no further read starts after that.
async function validateStrictLayout(fileHandle, parsed, fileSize, cdOffset, assertActive) {
  const ranges = [];
  let descriptorMismatch = false;
  const validateEntry = async (entry, group, headerBytes) => {
    const headerStart = entry.localHeaderOffset - group.start;
    const localHeader = headerBytes.subarray(headerStart, headerStart + LOCAL_HEADER_BYTES + entry.nameBytes.length);
    if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
      throw new ZipStrictValidationError('zip_strict_local_header_signature');
    }
    const localFlags = localHeader.readUInt16LE(6);
    const localMethod = localHeader.readUInt16LE(8);
    const localCrc = localHeader.readUInt32LE(14);
    const localCompressed = localHeader.readUInt32LE(18);
    const localUncompressed = localHeader.readUInt32LE(22);
    const localNameLength = localHeader.readUInt16LE(26);
    const localExtraLength = localHeader.readUInt16LE(28);
    // Bit 0 (encrypted) and bit 3 (data descriptor) decide how the entry is read.
    if (localMethod !== entry.method || (localFlags & 0x0009) !== (entry.flags & 0x0009)) {
      throw new ZipStrictValidationError('zip_strict_local_header_mismatch');
    }
    if (localNameLength !== entry.nameBytes.length) {
      throw new ZipStrictValidationError('zip_strict_local_name_mismatch');
    }
    const extraOffset = entry.localHeaderOffset + LOCAL_HEADER_BYTES + localNameLength;
    const dataOffset = extraOffset + localExtraLength;
    if (dataOffset > cdOffset) {
      throw new ZipStrictValidationError('zip_strict_local_header_out_of_range');
    }
    if (!localHeader.subarray(LOCAL_HEADER_BYTES).equals(entry.nameBytes)) {
      throw new ZipStrictValidationError('zip_strict_local_name_mismatch');
    }
    const localSizes = await readLocalSizes(
      fileHandle, extraOffset, localExtraLength, localCompressed, localUncompressed
    );
    if (!localSizes) throw new ZipStrictValidationError('zip_strict_local_header_mismatch');
    const localValuesMatch = [
      [localCrc, entry.crc32],
      [localSizes.compressedSize, entry.compressedSize],
      [localSizes.uncompressedSize, entry.size],
    ].every(([local, central]) => local === central || ((localFlags & 0x0008) !== 0 && local === 0));
    if (!localValuesMatch) {
      if ((localFlags & 0x0008) === 0) throw new ZipStrictValidationError('zip_strict_local_header_mismatch');
      // With a data descriptor these fields are zero or real. Any other value
      // is reported after the overlap check, which names the worse problem.
      descriptorMismatch = true;
    }
    const dataEnd = dataOffset + entry.compressedSize;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > cdOffset || dataEnd > fileSize) {
      throw new ZipStrictValidationError('zip_strict_entry_out_of_range');
    }
    entry.dataOffset = dataOffset;
    ranges.push({ start: entry.localHeaderOffset, end: dataEnd });
  };

  const groups = groupLocalHeaders(parsed.entries, cdOffset);
  const failures = [];
  let next = 0;
  const validateGroups = async () => {
    while (failures.length === 0 && next < groups.length) {
      const index = next++;
      const group = groups[index];
      try {
        assertActive();
        const headerBytes = await readExactAsync(fileHandle, group.start, group.end - group.start);
        for (const entry of group.entries) {
          assertActive();
          await validateEntry(entry, group, headerBytes);
        }
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  await Promise.all(Array.from({ length: LOCAL_HEADER_GROUP_CONCURRENCY }, validateGroups));
  // Report the first failure in file order, whichever read finished first.
  if (failures.length > 0) throw failures.sort((a, b) => a.index - b.index)[0].error;

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i].start < ranges[i - 1].end) {
      throw new ZipStrictValidationError('zip_strict_overlapping_entries');
    }
  }
  if (descriptorMismatch) throw new ZipStrictValidationError('zip_strict_local_header_mismatch');
}

// Backpressure wakeup for the inflater only: its caller re-checks `destroyed`.
// Writers are tracked by trackWritable, which rejects instead of waking.
async function waitForDrainOrClose(stream) {
  if (stream.destroyed || stream.closed || stream.errored) return;
  await new Promise(resolve => {
    const done = () => {
      stream.off('drain', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('drain', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

function writerClosedError() {
  return Object.assign(new Error('zip_stream_writer_closed'), { code: 'CRATE_ZIP_WRITER_CLOSED' });
}

// Watches an event-emitting writer for the whole of one entry. Any 'error',
// or a close / destroy / end before the entry finishes, becomes `failure` and
// rejects the write in progress. Returns null for other kinds of writer.
function trackWritable(writer) {
  if (!writer || typeof writer !== 'object') return null;
  // Older and non-Node emitters may offer only removeListener.
  const removeName = ['off', 'removeListener'].find(name => typeof writer[name] === 'function');
  if (!removeName || typeof writer.write !== 'function' || typeof writer.on !== 'function') return null;
  // The same function is passed to on() and to the remover: emitters outside
  // Node need not recognise the original of a once() listener.
  const remove = (name, listener) => {
    try { writer[removeName](name, listener); } catch (_) {}
  };
  // Node Writables report each write's outcome through its callback.
  const reportsWrites = typeof writer.writableLength === 'number';
  let failure = null;
  let errorEmitted = false;
  let wake = null;
  const fail = error => {
    if (!failure) failure = writer.errored || error || writerClosedError();
    if (wake) wake();
  };
  const onError = error => {
    errorEmitted = true;
    fail(error);
  };
  const onClose = () => fail(null);
  const isGone = () => Boolean(writer.errored || writer.destroyed || writer.writableEnded);
  const assertOpen = () => {
    if (!failure && isGone()) fail(null);
    if (failure) throw failure;
  };
  writer.on('error', onError);
  writer.on('close', onClose);
  return {
    assertOpen,
    isFailure(error) {
      return failure !== null && error === failure;
    },
    async write(chunk) {
      assertOpen();
      let silentDestroyTimer = null;
      try {
        await new Promise(resolve => {
          wake = resolve;
          // With emitClose: false a destroy emits nothing, and the write in
          // flight may never call back.
          silentDestroyTimer = setInterval(() => {
            if (isGone()) fail(null);
          }, SILENT_DESTROY_POLL_MS);
          try {
            if (reportsWrites) {
              // Wait for completion even when write() returns true: a write
              // below highWaterMark can still fail later.
              writer.write(chunk, error => {
                if (error) fail(error.code === 'ERR_STREAM_DESTROYED' ? null : error);
                resolve();
              });
              return;
            }
            const result = writer.write(chunk);
            if (result && typeof result.then === 'function') result.then(resolve, fail);
            else if (result === false) writer.on('drain', resolve);
            else resolve();
          } catch (error) {
            fail(error);
          }
        });
      } finally {
        clearInterval(silentDestroyTimer);
        if (!reportsWrites) remove('drain', wake);
        wake = null;
      }
      assertOpen();
    },
    dispose() {
      remove('error', onError);
      remove('close', onClose);
      // Our rejection already reports a writer's failure, so an 'error' event
      // that follows it must not surface as an uncaught exception.
      const errorPending = reportsWrites
        ? Boolean(writer.errored) && !writer._writableState?.errorEmitted
        : failure !== null;
      if (errorEmitted || !errorPending) return;
      const release = () => {
        remove('error', release);
        remove('close', release);
      };
      writer.on('error', release);
      writer.on('close', release);
      // A Writable still being destroyed emits 'error' when that finishes. In
      // every other case the event is already queued, or never comes.
      if (!reportsWrites || writer.closed) setImmediate(release);
    },
  };
}

async function deliverChunk(writer, trackedWriter, chunk) {
  if (!writer) return;
  if (typeof writer === 'function') {
    await writer(chunk);
    return;
  }
  if (trackedWriter) {
    await trackedWriter.write(chunk);
    return;
  }
  if (typeof writer.write === 'function') {
    await writer.write(chunk);
    return;
  }
  throw new TypeError('zip_stream_writer_invalid');
}

/**
 * Non-blocking variant of openZipArchive. Same null / admission contract.
 *
 * Options beyond openZipArchive:
 * - unicodePathExtra (default true): honour a CRC-bound Info-ZIP Unicode Path
 *   Extra Field (0x7075) for names that are not valid UTF-8.
 * - strictOpc (default false): before returning, require safe relative part
 *   names (no traversal, absolute, backslash, empty or non-UTF-8 names), no
 *   case-insensitive duplicates, Local File Headers that match the Central
 *   Directory, and non-overlapping entry data inside the archive body. A
 *   violation throws ZipStrictValidationError (code CRATE_ZIP_STRICT_VALIDATION).
 * - strictLayout (default false): only the Local File Header and overlap checks
 *   of strictOpc, for containers whose legacy entry names are not OPC names.
 * - sourceBuffer: read these already loaded bytes instead of opening filePath.
 *   The handle's sourceIdentity is then null.
 * - assertActive: called between the steps of opening and strict validation. It
 *   may throw (a deadline, a cancellation) to stop the open with that error.
 */
async function openZipArchiveAsync(filePath, options = {}) {
  const {
    maxFileBytes = ADMISSION_LIMITS.archiveFileBytes,
    maxEntries = ADMISSION_LIMITS.archiveEntries,
    maxTotalBytes = ADMISSION_LIMITS.archiveUncompressedBytes,
    maxCentralDirectoryBytes = DEFAULT_MAX_CENTRAL_DIR_BYTES,
    message = DEFAULT_ADMISSION_MESSAGE,
    unicodePathExtra = true,
    strictOpc = false,
    strictLayout = false,
    sourceBuffer = null,
    assertActive = () => {},
  } = options;

  let fileHandle = null;
  let keepOpen = false;
  try {
    try {
      fileHandle = Buffer.isBuffer(sourceBuffer)
        ? createBufferHandle(sourceBuffer)
        : await fs.promises.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    } catch (error) {
      if (error && error.code === 'ELOOP') throw admissionError(message);
      throw error;
    }

    const stats = await fileHandle.stat();
    if (!stats.isFile() || stats.size > maxFileBytes) {
      throw admissionError(message);
    }
    const fileSize = stats.size;
    const directory = await locateCentralDirectoryAsync(fileHandle, fileSize, maxEntries, maxCentralDirectoryBytes, message);
    if (!directory) return null;

    const cdBuffer = await readExactAsync(fileHandle, directory.cdOffset, directory.cdSize);
    const parsed = parseCentralDirectory(cdBuffer, directory, {
      maxEntries,
      maxTotalBytes,
      message,
      unicodePathExtra: unicodePathExtra !== false,
    });
    if (!parsed) return null;
    assertActive();
    if (strictOpc === true) validateStrictNames(parsed);
    if (strictOpc === true || strictLayout === true) {
      await validateStrictLayout(fileHandle, parsed, fileSize, directory.cdOffset, assertActive);
    }
    assertActive();

    let closed = false;
    const sourceIdentity = Buffer.isBuffer(sourceBuffer) ? null : {
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
    const resolveEntry = entryOrPath => {
      const entry = typeof entryOrPath === 'string' ? handle.findEntry(entryOrPath) : entryOrPath;
      if (!entry) {
        throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
      }
      return entry;
    };
    const prepareEntryRead = async (entry, entryMaxBytes, entryMessage) => {
      assertEntryReadable(entry, fileSize, entryMaxBytes, entryMessage);
      const localHeader = await readExactAsync(fileHandle, entry.localHeaderOffset, LOCAL_HEADER_BYTES);
      const dataOffset = getEntryDataOffset(entry, localHeader, fileSize);
      assertCompressedWithinCeiling(entry, entryMaxBytes, entryMessage);
      return dataOffset;
    };

    const handle = {
      entries: parsed.entries,
      fileSize,
      sourceIdentity,
      ...createLookupMethods(parsed),
      async readEntryAsync(entryOrPath, readOptions = {}) {
        if (closed) throw new Error('zip_archive_closed');
        const entry = resolveEntry(entryOrPath);
        const limits = resolveEntryOutputLimits(entry, readOptions.maxOutputBytes);
        const entryMaxBytes = limits.maxBytes;
        const entryMessage = readOptions.message || message;
        const dataOffset = await prepareEntryRead(entry, entryMaxBytes, entryMessage);
        const compressed = await readExactAsync(fileHandle, dataOffset, entry.compressedSize);
        let output;
        if (entry.method === 0) {
          output = compressed;
        } else {
          try {
            const inflateOptions = { maxOutputLength: limits.maxOutputLength };
            output = entry.size <= INLINE_INFLATE_BYTES && compressed.length <= INLINE_INFLATE_BYTES
              ? zlib.inflateRawSync(compressed, inflateOptions)
              : await inflateRawAsync(compressed, inflateOptions);
          } catch (error) {
            if (error && (error.code === 'ERR_BUFFER_TOO_LARGE' || error.code === 'ERR_OUT_OF_RANGE')) {
              throw outputTooLargeError(limits, entryMessage);
            }
            throw error;
          }
        }
        assertInflatedEntry(output, entry, entryMaxBytes, entryMessage);
        return output;
      },
      /**
       * Inflate one entry in bounded chunks, computing CRC-32 and SHA-256 in the
       * same pass and handing each verified-so-far chunk to `writer` (a function
       * returning void/Promise, or a Writable). The entry's CRC-32 and size are
       * checked only at the end: when this rejects, callers must discard
       * whatever the writer received.
       *
       * A Writable is not ended here. Resolving means it accepted every write
       * without error; if it errors, or closes, is destroyed or is ended
       * early, this rejects. It must be uncorked and able to make progress.
       */
      async streamEntryToHashAndWriter(entryOrPath, streamOptions = {}) {
        if (closed) throw new Error('zip_archive_closed');
        const entry = resolveEntry(entryOrPath);
        const entryMaxBytes = streamOptions.maxOutputBytes;
        const entryMessage = streamOptions.message || message;
        const chunkBytes = Number.isSafeInteger(streamOptions.chunkBytes) && streamOptions.chunkBytes > 0
          ? streamOptions.chunkBytes
          : DEFAULT_STREAM_CHUNK_BYTES;
        const writer = streamOptions.writer || null;
        const trackedWriter = trackWritable(writer);
        try {
          if (trackedWriter) trackedWriter.assertOpen();
          const dataOffset = await prepareEntryRead(entry, entryMaxBytes, entryMessage);

          const hash = crypto.createHash('sha256');
          let crc = 0;
          let size = 0;
          const accept = async chunk => {
            size += chunk.length;
            if (Number.isSafeInteger(entryMaxBytes) && size > entryMaxBytes) {
              throw admissionError(entryMessage);
            }
            if (size > entry.size) throw new Error('zip_corrupt_entry');
            crc = updateCrc32(crc, chunk);
            hash.update(chunk);
            await deliverChunk(writer, trackedWriter, chunk);
          };

          const readCompressedChunk = async offset => {
            if (closed) throw new Error('zip_archive_closed');
            const length = Math.min(chunkBytes, entry.compressedSize - offset);
            return readExactAsync(fileHandle, dataOffset + offset, length);
          };

          if (entry.method === 0) {
            for (let offset = 0; offset < entry.compressedSize;) {
              const chunk = await readCompressedChunk(offset);
              offset += chunk.length;
              await accept(chunk);
            }
          } else {
            const inflater = zlib.createInflateRaw({ chunkSize: Math.min(chunkBytes, 1024 * 1024) });
            let feedError = null;
            const feed = (async () => {
              try {
                for (let offset = 0; offset < entry.compressedSize;) {
                  if (inflater.destroyed) return;
                  const chunk = await readCompressedChunk(offset);
                  offset += chunk.length;
                  if (inflater.destroyed) return;
                  if (!inflater.write(chunk)) await waitForDrainOrClose(inflater);
                }
                if (!inflater.destroyed) inflater.end();
              } catch (error) {
                feedError = error;
                inflater.destroy(error);
              }
            })();
            try {
              for await (const chunk of inflater) {
                await accept(chunk);
              }
            } catch (error) {
              inflater.destroy();
              await feed;
              if (trackedWriter && trackedWriter.isFailure(error)) throw error;
              if (feedError) throw feedError;
              if (isParserAdmissionError(error)) throw error;
              if (error && error.message === 'zip_corrupt_entry') throw error;
              if (error && error.message === 'zip_archive_closed') throw error;
              if (error && typeof error.code === 'string' && error.code.startsWith('Z_')) {
                throw new Error('zip_corrupt_entry');
              }
              throw error;
            }
            await feed;
            if (feedError) throw feedError;
          }

          if (size !== entry.size || crc !== entry.crc32) {
            throw new Error('zip_corrupt_entry');
          }
          if (trackedWriter) trackedWriter.assertOpen();
          const sha256 = hash.digest('hex');
          return {
            size,
            crc32: crc,
            sha256,
            contentFingerprint: `${size}:${sha256}`,
          };
        } finally {
          if (trackedWriter) trackedWriter.dispose();
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        try { await fileHandle.close(); } catch (_) {}
      },
    };

    keepOpen = true;
    return handle;
  } finally {
    if (!keepOpen && fileHandle !== null) {
      try { await fileHandle.close(); } catch (_) {}
    }
  }
}

/**
 * Convenience wrapper: read one entry from an open async archive handle.
 * Equivalent to archive.readEntryAsync(entryOrPath, options).
 */
function readEntryAsync(archive, entryOrPath, options = {}) {
  if (!archive || typeof archive.readEntryAsync !== 'function') {
    return Promise.reject(new TypeError('zip_archive_handle_required'));
  }
  return archive.readEntryAsync(entryOrPath, options);
}

/**
 * Convenience wrapper: stream one entry through CRC-32 + SHA-256 (+ writer).
 * Equivalent to archive.streamEntryToHashAndWriter(entryOrPath, options).
 */
function streamEntryToHashAndWriter(archive, entryOrPath, options = {}) {
  if (!archive || typeof archive.streamEntryToHashAndWriter !== 'function') {
    return Promise.reject(new TypeError('zip_archive_handle_required'));
  }
  return archive.streamEntryToHashAndWriter(entryOrPath, options);
}

module.exports = {
  UnsupportedZipEntryError,
  ZipStrictValidationError,
  computeCrc32,
  updateCrc32,
  isUnsupportedZipEntryError,
  isZipStrictValidationError,
  openZipArchive,
  openZipArchiveAsync,
  readEntryAsync,
  streamEntryToHashAndWriter,
};
