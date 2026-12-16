/**
 * Crate v2.0 — InDesign/IDML Parser
 *
 * Extracts linked asset paths from .indd and .idml files.
 *
 * IDML (InDesign Markup Language) files are ZIP archives containing XML.
 * Linked assets are referenced via LinkResourceURI attributes in the XML.
 *
 * Format: file:/abs, file:///abs or file://localhost/abs (URI-encoded). Which
 * form InDesign itself writes is not verified here; all three are read.
 *
 * Key XML files inside IDML:
 *   - designmap.xml: document structure and references
 *   - Resources/Links.xml: link metadata (not always present)
 *   - Spreads/Spread_*.xml: spread content with placed items
 *
 * The LinkResourceURI attribute appears on <Link> elements and contains
 * the absolute file:// URI to the linked asset.
 *
 * Native INDD uses the active master page's contiguous XMP object when
 * available. Older and synthetic files retain their raw path fallback.
 */

'use strict';

const { BaseParser } = require('./base');
const { decodeXMLPath, fileUriToPath } = require('./xml-path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const {
  ADMISSION_LIMITS,
  admissionError,
  assertEntriesWithinBudget,
  assertFileWithinBudget,
  isChildProcessAdmissionError,
  isParserAdmissionError,
  parseArchiveListing,
} = require('./admission-budgets');
const zipReader = require('./zip-reader');

const execFileAsync = promisify(execFile);
const IDML_ADMISSION_MESSAGE = 'This InDesign file contains too much document data for Crate to inspect safely.';

const LINK_URI = Buffer.from('LinkResourceURI');
const LINK_FREE_XML = new Set([
  'resources/styles.xml', 'resources/graphic.xml', 'resources/preferences.xml',
  'resources/fonts.xml', 'xml/tags.xml', 'xml/mapping.xml',
]);

const XML_ATTRIBUTE = /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function* idmlLinks(xml) {
  for (const [tag] of xml.matchAll(/<Link(?=\s)[^<>]*>/g)) {
    let uri;
    for (const [, name, double, single] of tag.matchAll(XML_ATTRIBUTE)) {
      const value = double ?? single;
      if (name === 'StoredState' && value === 'Embedded') {
        uri = null;
        break;
      }
      if (name === 'LinkResourceURI') uri = value;
    }
    if (uri) yield decodeXMLPath(uri);
  }
}

// Keep the raw scan greedy and limited to the Users root, including its
// classic startup-volume spelling. Other volumes need explicit metadata.
const LINKED_ASSET_REGEX = /(?:\/Users\/|Macintosh HD:Users:)[^\x00-\x1f\x22\x27\x7f<>|*?\n\r]+\.(jpg|jpeg|png|gif|webp|svg|pdf|eps|ai|psd|psb|tiff|tif|indd|idml)/gi;

// Adobe XMP Toolkit, XMPFiles/source/FileHandlers/InDesign_Handler.cpp.
// The database pages can contain obsolete copies of both links and packets.
const PAGE_SIZE = 4096;
const MASTER = Buffer.from('0606edf5d81d46e5bd31efe7fe74b71d', 'hex');
const HEADER = Buffer.from('de39397951884b6c8e63eef8aee0dd38', 'hex');
const TRAILER = Buffer.from('fdcedb70f7864b4fa4d3c728b3417106', 'hex');
const MARKER_SIZE = 32;

function readMaster(bytes, offset) {
  const bigEndian = bytes[offset + 24] === 2;
  if (bigEndian) {
    const pages = bytes.readUInt32BE(offset + 280);
    if (pages >= 2 && pages * PAGE_SIZE <= bytes.length) {
      return { sequence: bytes.readBigUInt64BE(offset + 264), pages, bigEndian };
    }
  }
  // Adobe's XMP handler also reads little-endian master fields with
  // big-endian object streams. Keep the stream flag for the inner length.
  return {
    sequence: bytes.readBigUInt64LE(offset + 264),
    pages: bytes.readUInt32LE(offset + 280),
    bigEndian,
  };
}

function activeXmp(bytes) {
  if (bytes.length < 2 * PAGE_SIZE ||
      !bytes.subarray(0, 16).equals(MASTER) ||
      !bytes.subarray(PAGE_SIZE, PAGE_SIZE + 16).equals(MASTER)) return null;

  const first = readMaster(bytes, 0);
  const second = readMaster(bytes, PAGE_SIZE);
  const { pages, bigEndian } = second.sequence > first.sequence ? second : first;
  if (pages < 2) return null;

  let offset = pages * PAGE_SIZE;
  while (offset + 2 * MARKER_SIZE <= bytes.length) {
    if (!bytes.subarray(offset, offset + 16).equals(HEADER)) break;
    const length = bytes.readUInt32LE(offset + 24);
    const start = offset + MARKER_SIZE;
    const end = start + length;
    if (end + MARKER_SIZE > bytes.length || !bytes.subarray(end, end + 16).equals(TRAILER)) break;
    offset = end + MARKER_SIZE;
    if (length < 4) continue;
    const size = length - 4;
    const declared = bigEndian ? bytes.readUInt32BE(start) : bytes.readUInt32LE(start);
    // Adobe also accepts objects written with a reversed byte-order flag.
    if (declared !== size && (bigEndian ? bytes.readUInt32LE(start) : bytes.readUInt32BE(start)) !== size) continue;

    const packet = bytes.subarray(start + 4, end);
    let encoding = 'utf-8';
    if (packet[0] === 0 || (packet[0] === 0xfe && packet[1] === 0xff)) encoding = 'utf-16be';
    else if (packet[1] === 0 || (packet[0] === 0xff && packet[1] === 0xfe)) encoding = 'utf-16le';
    const decoder = new TextDecoder(encoding);
    if (!/^<(?:\?xpacket|\?xml|x:xmpmeta|rdf:RDF)\b/.test(decoder.decode(packet.subarray(0, 64)).trimStart())) continue;
    // INDD previews can exceed the IDML entry cap. The packet is bounded by the admitted file above.
    const xml = decoder.decode(packet);
    if (xml.includes('</x:xmpmeta>') || xml.includes('</rdf:RDF>')) return xml;
  }
  return null;
}

// Limit extraction to declared dependencies, excluding history, thumbnails
// and unrelated stRef fields. An empty active packet still supersedes raw data.
function* xmpLinks(xml) {
  let section;
  let inPath = false;
  for (const [token] of xml.matchAll(/<[^<>]*>|[^<>]+/g)) {
    const open = /^<xmpMM:(Ingredients|Manifest)(?=[\s/>])/.exec(token);
    if (open && !token.endsWith('/>')) section = open[1];
    if (!section) continue;
    if (token === '</xmpMM:' + section + '>') {
      section = null;
      inPath = false;
    } else if (token.startsWith('<')) {
      inPath = /^<stRef:filePath(?=[\s>])/.test(token) && !token.endsWith('/>');
      for (const [, name, double, single] of token.matchAll(XML_ATTRIBUTE)) {
        const value = double ?? single;
        if (name === 'stRef:filePath' || /^file:\//i.test(value)) yield decodeXMLPath(value);
      }
    } else {
      const text = token.trim();
      if (text && (inPath || /^file:\//i.test(text))) yield decodeXMLPath(text);
    }
  }
}

function nativePath(value) {
  if (/^file:/i.test(value)) return fileUriToPath(value);
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  if (value.startsWith('/')) return value.length > 1 && !value.startsWith('//') ? value : null;

  // Classic absolute HFS paths use a volume name followed by colon-separated
  // components. Never resolve relative HFS paths or infer a volume via I/O.
  if (value.includes('/') || !value.includes(':') || value.length > ADMISSION_LIMITS.parserReferencePathBytes) return null;
  const parts = value.split(':');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return parts[0].toLowerCase() === 'macintosh hd' ? '/' + parts.slice(1).join('/') : '/Volumes/' + parts.join('/');
}

// Search for the interleaved ASCII prefix first. This avoids decoding a full
// binary document twice and also finds strings starting on odd byte offsets.
const WIDE_PREFIXES = ['/Users/', 'Macintosh HD:', 'file:'].map(value =>
  Buffer.from(value, 'utf16le').subarray(0, -1));

function* wideLinks(bytes) {
  // Consume whole candidates in byte order, so a file URI cannot also
  // contribute its undecoded /Users/ suffix as a separate path.
  const positions = WIDE_PREFIXES.map(prefix => bytes.indexOf(prefix));
  while (true) {
    let offset = Infinity;
    for (const pos of positions) if (pos >= 0 && pos < offset) offset = pos;
    if (offset === Infinity) return;
    const prefix = WIDE_PREFIXES[positions.indexOf(offset)];
    // The middle bytes of a wide ASCII prefix are identical in both
    // encodings. Prefer an explicit BOM, then natural alignment.
    const hasBeBom = bytes[offset - 3] === 0xfe && bytes[offset - 2] === 0xff;
    const bigEndian = bytes[offset - 1] === 0 &&
      (hasBeBom || bytes[offset + prefix.length] !== 0 || offset % 2 === 1);
    const start = bigEndian ? offset - 1 : offset;
    const limit = Math.min(bytes.length, start + 2 * ADMISSION_LIMITS.parserReferencePathBytes);
    let end = start;
    while (end + 1 < limit) {
      const unit = bigEndian ? bytes.readUInt16BE(end) : bytes.readUInt16LE(end);
      if (unit < 32 || unit === 127 || unit === 34 || unit === 39 || unit === 60 || unit === 62) break;
      end += 2;
    }
    for (let i = 0; i < positions.length; i++) {
      if (positions[i] >= 0 && positions[i] < end) positions[i] = bytes.indexOf(WIDE_PREFIXES[i], end);
    }
    const data = bytes.subarray(start, end);
    const value = (bigEndian ? Buffer.from(data).swap16() : data).toString('utf16le');
    const linked = nativePath(value);
    if (linked && /\.(?:jpe?g|png|gif|webp|svg|pdf|eps|ai|psd|psb|tiff?|indd|idml)$/i.test(linked)) yield linked;
  }
}

function* fallbackLinks(bytes) {
  const content = bytes.toString('utf8');
  for (const [linked] of content.matchAll(LINKED_ASSET_REGEX)) {
    yield linked.startsWith('/') ? linked : nativePath(linked);
  }
  yield* wideLinks(bytes);
}

class InDesignParser extends BaseParser {
  /**
   * Extract linked assets from an InDesign/IDML file.
   *
   * @param {string} filePath - Absolute path to the .indd or .idml file
   * @returns {Promise<Array<{path: string, source: string, exists: boolean}>>}
   */
  async extractAssets(filePath) {
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.idml') {
      return this.extractFromIDML(filePath);
    } else {
      return this.extractFromINDD(filePath);
    }
  }

  /**
   * Extract links from IDML (ZIP + XML format)
   */
  async extractFromIDML(filePath) {
    const assets = [];
    let extractedXmlBytes = 0;
    // One existence check per distinct path in this extraction; every link
    // still goes through appendAsset, so admission budgets are unchanged.
    const existence = new Map();

    assertFileWithinBudget(
      filePath,
      ADMISSION_LIMITS.archiveFileBytes,
      IDML_ADMISSION_MESSAGE
    );

    const scanXmlContent = rawBuf => {
      extractedXmlBytes += rawBuf.length;
      if (extractedXmlBytes > ADMISSION_LIMITS.idmlXmlBytes) {
        throw admissionError(IDML_ADMISSION_MESSAGE);
      }

      if (!rawBuf.includes(LINK_URI)) return;
      for (const uri of idmlLinks(rawBuf.toString('utf8'))) {
        const assetPath = this.decodeFileURI(uri);

        if (assetPath && this.isUserPath(assetPath)) {
          let exists = existence.get(assetPath);
          if (exists === undefined) {
            exists = this.fileExists(assetPath);
            existence.set(assetPath, exists);
          }
          this.appendAsset(assets, {
            path: assetPath,
            source: 'idml-link',
            exists
          }, IDML_ADMISSION_MESSAGE);
        }
      }
    };

    let archive = null;
    try {
      archive = zipReader.openZipArchive(filePath, {
        maxFileBytes: ADMISSION_LIMITS.archiveFileBytes,
        maxEntries: ADMISSION_LIMITS.archiveEntries,
        maxTotalBytes: ADMISSION_LIMITS.archiveUncompressedBytes,
        message: IDML_ADMISSION_MESSAGE,
      });

      let entries;
      if (archive) {
        entries = archive.entries;
      } else {
        const { stdout } = await execFileAsync('/usr/bin/unzip', ['-l', filePath], {
          timeout: 10000,
          maxBuffer: ADMISSION_LIMITS.archiveListingBufferBytes,
          encoding: 'utf8'
        });
        entries = parseArchiveListing(stdout, { message: IDML_ADMISSION_MESSAGE });
      }

      // Even skipped resources count against every declared XML budget.
      const xmlFiles = entries.filter(entry => entry.path.toLowerCase().endsWith('.xml'));
      assertEntriesWithinBudget(xmlFiles, {
        maxEntries: ADMISSION_LIMITS.idmlXmlEntries,
        maxEntryBytes: ADMISSION_LIMITS.idmlXmlEntryBytes,
        maxTotalBytes: ADMISSION_LIMITS.idmlXmlBytes,
        message: IDML_ADMISSION_MESSAGE,
      });

      for (const entry of xmlFiles) {
        const name = path.posix.normalize(entry.path.replace(/\\/g, '/')).toLowerCase();
        if (LINK_FREE_XML.has(name)) continue;
        try {
          let raw;
          if (archive) {
            try {
              raw = archive.readEntry(entry, {
                maxOutputBytes: ADMISSION_LIMITS.idmlXmlEntryBytes,
                message: IDML_ADMISSION_MESSAGE,
              });
            } catch (error) {
              if (!zipReader.isUnsupportedZipEntryError(error)) throw error;
            }
          }
          if (raw === undefined) {
            const { stdout } = await execFileAsync('/usr/bin/unzip', ['-p', filePath, entry.path], {
              timeout: 10000,
              encoding: 'buffer',
              maxBuffer: ADMISSION_LIMITS.idmlXmlEntryBytes
            });
            raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
          }
          scanXmlContent(raw);
        } catch (e) {
          if (isParserAdmissionError(e)) throw e;
          if (isChildProcessAdmissionError(e)) throw admissionError(IDML_ADMISSION_MESSAGE);
          // Failed to extract this XML file — continue with others
        }
      }
    } catch (e) {
      if (isParserAdmissionError(e)) throw e;
      if (isChildProcessAdmissionError(e)) throw admissionError(IDML_ADMISSION_MESSAGE);
      // Failed to list IDML contents — return empty array
      console.error('[InDesignParser] Could not inspect IDML contents.');
    } finally {
      if (archive) archive.close();
    }

    return this.deduplicateAssets(assets);
  }

  async extractFromINDD(filePath) {
    const assets = [];
    const bytes = this.readFileBuffer(filePath);
    const xml = activeXmp(bytes);
    const links = xml === null ? fallbackLinks(bytes) : xmpLinks(xml);
    for (const value of links) {
      const linkedPath = xml === null ? value : nativePath(value);
      if (!linkedPath || !this.isUserPath(linkedPath)) continue;
      this.appendAsset(assets, {
        path: linkedPath,
        source: 'indd-regex',
        exists: this.fileExists(linkedPath)
      });
    }

    return this.deduplicateAssets(assets);
  }

  /**
   * Decode a file URI to an absolute path
   *
   * Handles, through the shared reader used by watching:
   *   - file:/Users/name/file.jpg, file:///Users/name/file.jpg and
   *     file://localhost/Users/name/file.jpg
   *   - URL-encoded characters (%20 for space, etc.)
   * @param {string} uri - The file URI, already XML-entity-decoded
   * @returns {string|null} - Decoded absolute path, or null if not a file URI
   */
  decodeFileURI(uri) {
    const shared = fileUriToPath(uri);
    if (shared !== null) return shared;

    // Preserve Quick Package's literal file://// spelling only. Reuse the
    // shared checks before restoring its second slash, never after decoding.
    if (typeof uri !== 'string' || !uri.startsWith('file:////')) return null;
    const local = fileUriToPath(uri.replace('file:////', 'file:///'));
    return local === null ? null : '/' + local;
  }

  static get extensions() {
    return ['.indd', '.idml'];
  }

  static get displayName() {
    return 'Adobe InDesign';
  }
}

module.exports = { InDesignParser };
