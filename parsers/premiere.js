'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { BaseParser } = require('./base');
const { decodeXMLPath } = require('./xml-path');
const {
  ADMISSION_LIMITS,
  admissionError,
  isParserAdmissionError,
} = require('./admission-budgets');

const PREMIERE_ADMISSION_MESSAGE = 'This Premiere project expands beyond Crate\'s safe inspection limit.';

function getPremiereInputBudget(header) {
  return header[0] === 0x1f && header[1] === 0x8b
    ? ADMISSION_LIMITS.premiereCompressedBytes
    : ADMISSION_LIMITS.localParserFileBytes;
}

const CHUNK_BYTES = 256 * 1024;
const TAGS = [
  ['ActualMediaFilePath', 'prproj-mediapath'],
  ['FilePath', 'prproj-filepath'],
  ['RelativePath', 'prproj-relativepath'],
].map(([name, source]) => ({
  open: Buffer.from(`<${name}>`),
  close: Buffer.from(`</${name}>`),
  source,
}));
const GENERIC = 'prproj-generic';
const PRIORITY = [...TAGS.map(tag => tag.source), GENERIC];
const LOOKBEHIND = Math.max(...TAGS.map(tag => tag.open.length));
const ROOTS = [Buffer.from('/Users/'), Buffer.from('/Volumes/')];
const ROOT_WIDTH = Math.max(...ROOTS.map(root => root.length));
const GENERIC_MEDIA = /^\/(?:Users|Volumes)\/[^\x00-\x1f\x22\x27\x7f<>|*?]+\.(?:mp4|mov|avi|mkv|mxf|mpg|mpeg|m4v|wmv|flv|webm|jpg|jpeg|png|gif|tiff|tif|psd|ai|pdf|eps|svg|wav|mp3|aiff|aif|m4a|aac|wma|flac|ogg|r3d|braw|ari|exr|dpx|aep|aet|mogrt|sesx|cube|look|3dl|srt|vtt|c4d|heic|webp|psb)$/i;

// Keep bytes until the complete value is available so UTF-8 and XML entities
// can straddle reads. A specific tag owns its value even if it fails validation.
function createScanner(emit) {
  let carry = Buffer.alloc(0);
  let resume = 0;
  return function scan(chunk, final = false) {
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let cursor = resume;
    while (cursor < data.length) {
      const marker = data.indexOf(0x3e, cursor); // >
      if (marker === -1) {
        cursor = data.length;
        break;
      }
      const start = marker + 1;
      const tag = TAGS.find(({ open }) =>
        start >= open.length && data[start - open.length] === 0x3c &&
        data.subarray(start - open.length, start).equals(open));
      if (!tag) {
        if (!final && data.length - start < ROOT_WIDTH) {
          cursor = marker;
          break;
        }
        if (data[start] !== 0x2f || !ROOTS.some(root => data.subarray(start, start + root.length).equals(root))) {
          cursor = start;
          continue;
        }
      }

      const end = data.indexOf(0x3c, start); // <
      const length = (end === -1 ? data.length : end) - start;
      if (length > ADMISSION_LIMITS.parserReferencePathBytes) {
        throw admissionError('This Premiere project contains an oversized file reference.');
      }
      if (!final && (end === -1 || (tag && end + tag.close.length > data.length))) {
        cursor = marker;
        break;
      }
      const value = data.toString('utf8', start, start + length);
      if (tag) {
        if (end !== -1 && data.subarray(end, end + tag.close.length).equals(tag.close)) {
          emit(value, tag.source);
        }
      } else if (GENERIC_MEDIA.test(value)) {
        emit(value, GENERIC);
      }
      cursor = end === -1 ? data.length : end;
    }
    // Keep just enough opening-tag context, without revisiting earlier markers.
    const from = Math.max(0, cursor - LOOKBEHIND + 1);
    carry = Buffer.from(data.subarray(from));
    resume = cursor - from;
  };
}

async function scanProject(fd, inputBudget, gzip, emit) {
  const scan = createScanner(emit);
  let inputBytes = 0;
  let outputBytes = 0;
  const counter = new Transform({
    transform(chunk, encoding, done) {
      inputBytes += chunk.length;
      if (inputBytes > inputBudget) return done(admissionError(PREMIERE_ADMISSION_MESSAGE));
      done(null, chunk);
    },
  });
  const sink = new Writable({
    write(chunk, encoding, done) {
      outputBytes += chunk.length;
      if (outputBytes > ADMISSION_LIMITS.premiereDecompressedBytes) {
        return done(admissionError(PREMIERE_ADMISSION_MESSAGE));
      }
      try {
        scan(chunk);
      } catch (error) {
        return done(error);
      }
      done();
    },
  });
  const stages = gzip ? [counter, zlib.createGunzip({ chunkSize: CHUNK_BYTES })] : [counter];
  const input = fs.createReadStream(null, {
    fd, start: 0, autoClose: false, highWaterMark: CHUNK_BYTES,
    // pipeline destroys all stages on error. Even with autoClose disabled,
    // destroy() would otherwise close the descriptor needed for a plain retry.
    fs: { read: fs.read, close: (_, done) => done() },
  });
  const closed = new Promise(resolve => input.once('close', resolve));
  try {
    await pipeline(input, ...stages, sink);
    scan(Buffer.alloc(0), true);
  } finally {
    input.destroy();
    await closed; // Wait for any pending read before reusing or closing fd.
  }
}

class PremiereParser extends BaseParser {
  async extractAssets(filePath) {
    let fd;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error.code === 'ELOOP') throw admissionError(PREMIERE_ADMISSION_MESSAGE);
      throw error;
    }

    try {
      const stats = fs.fstatSync(fd);
      if (!stats.isFile()) throw admissionError(PREMIERE_ADMISSION_MESSAGE);
      const header = Buffer.alloc(2);
      const size = Math.min(stats.size, header.length);
      let offset = 0;
      while (offset < size) {
        const count = fs.readSync(fd, header, offset, size - offset, offset);
        if (!count) throw admissionError('The Premiere project changed during inspection.');
        offset += count;
      }
      const budget = getPremiereInputBudget(header);
      if (stats.size > budget) throw admissionError(PREMIERE_ADMISSION_MESSAGE);

      const directory = path.resolve(path.dirname(filePath));
      const existence = new Map();
      let assets = [];
      const emit = (value, source) => {
        let linkedPath = this.decodeXMLEntities(value);
        if (!linkedPath.trim() || /[\x00-\x1f\x7f]/.test(linkedPath)) return;
        if (source === 'prproj-relativepath') {
          linkedPath = path.resolve(directory, linkedPath.replace(/\\/g, '/'));
          if (linkedPath === directory) return;
        }
        if (/\.(?:cfa|pek|ims|mcdb|prv)$/i.test(linkedPath) || !this.isUserPath(linkedPath)) return;
        if (!existence.has(linkedPath)) existence.set(linkedPath, this.fileExists(linkedPath));
        this.appendAsset(assets, { path: linkedPath, source, exists: existence.get(linkedPath) });
      };

      const gzip = header[0] === 0x1f && header[1] === 0x8b;
      try {
        await scanProject(fd, budget, gzip, emit);
      } catch (error) {
        if (!gzip || isParserAdmissionError(error) ||
            !['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT'].includes(error.code)) throw error;
        // Discard any partially inflated results before the legacy plain scan.
        assets = [];
        await scanProject(fd, ADMISSION_LIMITS.localParserFileBytes, false, emit);
      }
      assets.sort((a, b) => PRIORITY.indexOf(a.source) - PRIORITY.indexOf(b.source));
      return this.deduplicateAssets(assets);
    } finally {
      fs.closeSync(fd);
    }
  }

  decodeXMLEntities(str) {
    return decodeXMLPath(str);
  }

  static get extensions() {
    return ['.prproj'];
  }

  static get displayName() {
    return 'Adobe Premiere Pro';
  }
}

module.exports = { PremiereParser, getPremiereInputBudget };
