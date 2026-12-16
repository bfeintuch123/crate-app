'use strict';

const fs = require('fs');
const path = require('path');
const { BaseParser } = require('./base');
const { ADMISSION_LIMITS, admissionError, isParserAdmissionError } = require('./admission-budgets');

const ADMISSION_MESSAGE = 'This After Effects project is too large or complex to inspect safely.';
const LIST_TYPES = new Set(['Fold', 'Item', 'Pin ', 'Als2', 'Prxy', 'Sfdr']);
const MAX_DEPTH = 64;
const MAX_CHUNKS = 100000;
const MAX_ALIAS_BYTES = 1024 * 1024;

// Regex to find macOS absolute paths to media files in binary data.
// Includes video, audio, image, and compositing formats common in AE projects.
const LINKED_ASSET_REGEX = /\/Users\/[^\x00-\x1f\x22\x27\x7f<>|*?\n\r]+\.(mp4|mov|avi|mkv|mxf|webm|wmv|flv|wav|mp3|aiff|aif|m4a|aac|ogg|flac|jpg|jpeg|png|gif|tiff|tif|psd|ai|pdf|eps|svg|exr|dpx|cin|hdr|raw|cr2|nef|arw|dng|bmp|tga|webp)/gi;

// Also scan for /Volumes/ paths (external drives, common in video production)
const VOLUMES_ASSET_REGEX = /\/Volumes\/[^\x00-\x1f\x22\x27\x7f<>|*?\n\r]+\.(mp4|mov|avi|mkv|mxf|webm|wmv|flv|wav|mp3|aiff|aif|m4a|aac|ogg|flac|jpg|jpeg|png|gif|tiff|tif|psd|ai|pdf|eps|svg|exr|dpx|cin|hdr|raw|cr2|nef|arw|dng|bmp|tga|webp)/gi;

// Scan for After Effects specific files (nested comps, project references)
const AEP_ASSET_REGEX = /\/Users\/[^\x00-\x1f\x22\x27\x7f<>|*?\n\r]+\.(aep|aet|aepx)/gi;
const AEP_VOLUMES_REGEX = /\/Volumes\/[^\x00-\x1f\x22\x27\x7f<>|*?\n\r]+\.(aep|aet|aepx)/gi;

// All callers check the requested range against the file or parent first.
function readAt(fd, offset, size) {
  const buffer = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const count = fs.readSync(fd, buffer, filled, size - filled, offset + filled);
    if (!count) throw admissionError('The After Effects project changed during inspection.');
    filled += count;
  }
  return buffer;
}

function jsonPath(data) {
  let end = data.length;
  while (end && data[end - 1] === 0) end--;
  try {
    return JSON.parse(data.toString('utf8', 0, end))?.fullpath;
  } catch {
    return null;
  }
}

// Check raw components before join or normalize can erase ambiguous roots or parent segments.
function invalidPath(value) {
  return typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) ||
    value.startsWith('//') || /(?:^|\/)\.\.(?:\/|$)/.test(value);
}

function normalizeLinkedPath(value) {
  if (invalidPath(value) || !path.posix.isAbsolute(value)) return null;
  const normalized = path.posix.normalize(value);
  return normalized === '/' || invalidPath(normalized) ? null : normalized;
}

function aliasPath(data) {
  if (data.length < 8) return null;
  const end = data.readUInt16BE(4);
  const version = data.readUInt16BE(6);
  if (version !== 2 && version !== 3) return null;
  let pos = version === 2 ? 150 : 54;
  if (end < pos || end > data.length) return null;
  let target = '';
  let mount = '';
  while (pos + 4 <= end) {
    const tag = data.readUInt16BE(pos);
    const length = data.readUInt16BE(pos + 2);
    if (tag === 0xffff) break;
    const start = pos + 4;
    pos = start + length + (length & 1);
    if (pos > end) return null;
    if (tag === 18) target = data.toString('utf8', start, start + length);
    if (tag === 19) mount = data.toString('utf8', start, start + length);
  }
  if (!target || invalidPath(target) || invalidPath(mount)) return null;
  target = path.posix.normalize(target);
  if (target === '/') return null;
  if (mount) {
    if (!path.posix.isAbsolute(mount)) return null;
    mount = path.posix.normalize(mount);
    if (mount !== '/') mount = mount.replace(/\/$/, '');
    if (mount === '/' || (target !== mount && !target.startsWith(mount + '/'))) {
      target = path.posix.join(mount, target);
    }
  }
  return normalizeLinkedPath(target);
}

function walkProject(fd, end, emit) {
  const stack = [{ offset: 12, end }];
  let visited = 0;
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const { offset } = frame;
    if (offset + 8 > frame.end) {
      stack.pop();
      // Keep only offsets until the whole Als2 has been seen. An alas record
      // takes precedence over stale binary aliases in either order.
      if (frame.type === 'Als2' && !frame.aliases.hasJson) {
        for (const [start, size] of frame.aliases.pending) {
          emit(aliasPath(readAt(fd, start, size)), 'aep-alis');
        }
      }
      continue;
    }
    if (++visited > MAX_CHUNKS) throw admissionError(ADMISSION_MESSAGE);
    const header = readAt(fd, offset, 8);
    const id = header.toString('latin1', 0, 4);
    const size = header.readUInt32BE(4);
    const start = offset + 8;
    // A uint32 length plus a file offset capped at 256 MiB is always safe.
    const next = start + size + (size & 1);
    if (size > frame.end - start || next <= offset) {
      frame.offset = frame.end;
      continue;
    }
    // A final odd child may end exactly at the parent boundary without a pad.
    frame.offset = Math.min(frame.end, next);

    if (id === 'LIST' && size >= 4) {
      const type = readAt(fd, start, 4).toString('latin1');
      if (!LIST_TYPES.has(type)) continue; // Skip Layr, RQue and unknown lists.
      if (stack.length > MAX_DEPTH) throw admissionError(ADMISSION_MESSAGE);
      const aliases = type === 'Als2' ? { hasJson: false, pending: [] } : frame.aliases;
      stack.push({ type, offset: start + 4, end: start + size, aliases });
    } else if (id === 'alas' && size <= MAX_ALIAS_BYTES) {
      const accepted = emit(jsonPath(readAt(fd, start, size)), 'aep-alas');
      if (accepted && frame.aliases) frame.aliases.hasJson = true;
    } else if (id === 'alis' && size <= MAX_ALIAS_BYTES) {
      if (!frame.aliases) emit(aliasPath(readAt(fd, start, size)), 'aep-alis');
      else if (!frame.aliases.hasJson) frame.aliases.pending.push([start, size]);
    }
  }
}

function scanLegacy(content, emit) {
  for (const regex of [LINKED_ASSET_REGEX, VOLUMES_ASSET_REGEX, AEP_ASSET_REGEX, AEP_VOLUMES_REGEX]) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(content)) !== null) emit(match[0], 'aep-regex');
  }
}

class AfterEffectsParser extends BaseParser {
  async extractAssets(filePath) {
    const resolvedFilePath = path.resolve(filePath);
    let fd;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error.code === 'ELOOP') throw admissionError(ADMISSION_MESSAGE);
      throw error;
    }

    const assets = [];
    let legacy = false;
    const existence = new Map();
    const emit = (linkedPath, source) => {
      const normalized = normalizeLinkedPath(linkedPath);
      if (!normalized || normalized === resolvedFilePath || !this.isUserPath(normalized)) return false;
      if (/\.(?:aep|aet|aepx)$/i.test(normalized)) source = 'aep-project-ref';
      if (!existence.has(normalized)) existence.set(normalized, this.fileExists(normalized));
      this.appendAsset(assets, { path: normalized, source, exists: existence.get(normalized) });
      return true;
    };

    try {
      const stats = fs.fstatSync(fd);
      if (!stats.isFile() || stats.size > ADMISSION_LIMITS.localParserFileBytes) {
        throw admissionError(ADMISSION_MESSAGE);
      }
      const header = readAt(fd, 0, Math.min(12, stats.size));
      if (header.toString('latin1', 0, 4) === 'RIFX' && header.toString('latin1', 8) === 'Egg!') {
        const end = 8 + header.readUInt32BE(4);
        if (end >= 12 && end <= stats.size) walkProject(fd, end, emit);
      } else {
        legacy = true;
        scanLegacy(readAt(fd, 0, stats.size).toString('utf8'), emit);
      }
    } catch (error) {
      if (isParserAdmissionError(error)) throw error;
      if (!legacy || !assets.length) throw new Error(`Failed to parse After Effects file: ${error.message}`);
    } finally {
      fs.closeSync(fd);
    }
    return this.deduplicateAssets(assets);
  }

  static get extensions() {
    return ['.aep', '.aet'];
  }

  static get displayName() {
    return 'Adobe After Effects';
  }
}

module.exports = { AfterEffectsParser };
