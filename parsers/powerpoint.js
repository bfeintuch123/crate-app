/**
 * Crate v2.0 — PowerPoint/Keynote Parser
 *
 * Extracts embedded media from .pptx/.pptm and .key presentation files.
 *
 * Both formats are ZIP archives:
 *   - .pptx/.pptm (PowerPoint): Media lives in ppt/media/ folder
 *   - .key (Keynote): Media lives in Data/ folder. A .key may also be a folder
 *     with the same contents (see keynote-iwa.js)
 *
 * Unlike other parsers that find LINKED assets (external files),
 * this parser extracts EMBEDDED assets (files stored inside the archive).
 * The extracted files are copies — the originals may or may not exist elsewhere.
 *
 * Ported from Crate v1.3 extractEmbeddedMedia() function (main.js:1330-1513)
 *
 * This parser:
 *   1. Lists ZIP contents using /usr/bin/unzip -l
 *   2. Filters for media files in the appropriate folder (ppt/media/ or Data/)
 *   3. Extracts each file to memory using /usr/bin/unzip -p
 *   4. Returns metadata about each embedded file
 *
 * Note: Unlike linked assets, embedded files are EXTRACTED COPIES.
 * The 'path' field contains the internal ZIP path, not a filesystem path.
 * Use the extractToDirectory() method to actually extract files.
 */

'use strict';

const { BaseParser } = require('./base');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  ADMISSION_LIMITS,
  admissionError,
  appendReferenceWithinBudget,
  assertBufferWithinBudget,
  assertEntriesWithinBudget,
  assertFileWithinBudget,
  isChildProcessAdmissionError,
  isParserAdmissionError,
  parseArchiveListing,
  readFileWithinBudget,
} = require('./admission-budgets');
const {
  createPackageDirectoryWriter,
  ensureSafePackageDirectory,
  removeCreatedPackageFiles,
  sanitizePackageFileName,
} = require('./package-safety');
const {
  computeCrc32,
  isUnsupportedZipEntryError,
  isZipStrictValidationError,
  openZipArchive,
  openZipArchiveAsync,
} = require('./zip-reader');
const {
  findKeynoteEntriesInUse,
  isKeynoteDirectoryBundle,
  isKeynoteInternalMediaName,
  openKeynoteBundleArchive,
  stripKeynoteNumericSuffix,
} = require('./keynote-iwa');

const execFileAsync = promisify(execFile);
const PRESENTATION_ADMISSION_MESSAGE = 'This presentation contains too much embedded media for Crate to inspect safely.';

function safeDisplayName(rawName, fallbackName) {
  return sanitizePackageFileName(path.basename(String(rawName || fallbackName || 'file')), fallbackName || 'file');
}

function formatEmbeddedMediaExtractionFailure(archivePath, zipPath) {
  const mediaName = safeDisplayName(getKeynoteArchiveEntryTail(zipPath) || zipPath, 'embedded media');
  const archiveName = safeDisplayName(archivePath, 'presentation');
  return `Could not extract embedded media ${mediaName} from ${archiveName}.`;
}

function formatEmbeddedMediaInspectionFailure(archivePath) {
  const archiveName = safeDisplayName(archivePath, 'presentation');
  return `Could not inspect embedded media in ${archiveName}.`;
}

// Media file extensions to extract
const EMBEDDED_MEDIA_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.tif', '.tiff', '.heic', '.bmp',
  '.svg', '.pdf', '.eps', '.mp4', '.mov', '.m4v', '.avi', '.wmv',
  '.mp3', '.m4a', '.wav', '.aac'
]);

// Office Open XML presentations; .pptm differs only by its VBA part.
const OOXML_PRESENTATION_EXTENSIONS = new Set(['.pptx', '.pptm']);

const KEYNOTE_SAFE_WILDCARD_TAIL = /^[A-Za-z0-9][A-Za-z0-9._ ()-]*\.[A-Za-z0-9]{2,5}$/;
const KEYNOTE_SAFE_WILDCARD_CHAR = /^[A-Za-z0-9._ ()-]$/;

function hasEmbeddedMediaExtension(name) {
  return EMBEDDED_MEDIA_EXTENSIONS.has(path.extname(String(name || '')).toLowerCase());
}

function isSafeKeynoteWildcardTail(candidate) {
  if (!candidate || candidate.includes('/') || candidate.includes('\\')) return false;
  if (/[\x00-\x1f\x7f*?\[\]{}]/.test(candidate)) return false;
  if (!KEYNOTE_SAFE_WILDCARD_TAIL.test(candidate)) return false;
  return hasEmbeddedMediaExtension(candidate);
}

function isUsefulKeynoteOutputTail(tail) {
  const stripped = stripKeynoteNumericSuffix(tail);
  const stem = path.basename(stripped, path.extname(stripped)).trim();
  return stem.length >= 3;
}

function getKeynoteArchiveEntryTail(zipPath) {
  if (typeof zipPath !== 'string' || !zipPath.startsWith('Data/')) return null;

  const entryName = path.basename(zipPath).trim();
  if (!entryName) return null;
  if (!hasEmbeddedMediaExtension(entryName)) return null;

  let suffixStart = entryName.length;
  while (suffixStart > 0 && KEYNOTE_SAFE_WILDCARD_CHAR.test(entryName[suffixStart - 1])) {
    suffixStart -= 1;
  }

  const candidate = entryName.slice(suffixStart).trim();
  return isSafeKeynoteWildcardTail(candidate) ? candidate : null;
}

function getKeynoteArchiveEntryOutputTail(zipPath, wildcardTail = null) {
  if (typeof zipPath !== 'string' || !zipPath.startsWith('Data/')) return null;

  const entryName = path.basename(zipPath).trim();
  if (!entryName) return wildcardTail;

  const tail = wildcardTail || getKeynoteArchiveEntryTail(zipPath);
  if (tail && isUsefulKeynoteOutputTail(tail)) return tail;

  const displayName = entryName
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/[\x00-\x1f\x7f*?\[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const displayTail = safeDisplayName(displayName, tail || 'embedded media');
  if (hasEmbeddedMediaExtension(displayTail)) return displayTail;
  return tail;
}

function getUniqueKeynoteWildcardFallback(zipPath, assets) {
  const tail = getKeynoteArchiveEntryTail(zipPath);
  if (!tail) return null;

  const matches = (assets || [])
    .filter(asset => asset && typeof asset.zipPath === 'string')
    .filter(asset => asset.zipPath.startsWith('Data/'))
    .filter(asset => hasEmbeddedMediaExtension(asset.zipPath))
    .filter(asset => path.basename(asset.zipPath).trim().endsWith(tail));
  if (matches.length !== 1) return null;

  return {
    tail,
    wildcardPath: `Data/*${tail}`,
  };
}

const UNZIP_GLOB_META_RE = /[*?[\]\\]/;
const MAX_UNZIP_WILDCARD_CHECKS = 25_000;

function findLastUnzipMetaIndex(pattern) {
  for (let i = pattern.length - 1; i >= 0; i -= 1) {
    const ch = pattern[i];
    if (ch === '*' || ch === '?' || ch === '[' || ch === ']' || ch === '\\') return i;
  }
  return -1;
}

function countUnzipPatternMatches(entries, pattern, budget = null) {
  if (typeof pattern !== 'string') return 0;
  const firstMeta = pattern.search(UNZIP_GLOB_META_RE);
  if (firstMeta < 0) {
    let count = 0;
    for (const entry of entries || []) {
      if (entry && entry.path === pattern) {
        count += 1;
        if (count >= 2) return count;
      }
    }
    return count;
  }
  // Provable superset of Info-ZIP /usr/bin/unzip matching across *, ?, [...],
  // \], and byte-level ? matching over multi-byte UTF-8: any entry matched by
  // unzip MUST start with the literal prefix before the first metacharacter and
  // end with the literal suffix after the last metacharacter.
  const lastMeta = findLastUnzipMetaIndex(pattern);
  const prefix = pattern.slice(0, firstMeta);
  const suffix = pattern.slice(lastMeta + 1);
  const minLen = prefix.length + suffix.length;
  let count = 0;
  for (const entry of entries || []) {
    if (budget) {
      budget.checks += 1;
      if (budget.checks > MAX_UNZIP_WILDCARD_CHECKS) {
        throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
      }
    }
    const p = entry && entry.path;
    if (typeof p !== 'string' || p.length < minLen) continue;
    if (p.startsWith(prefix) && p.endsWith(suffix)) {
      count += 1;
      if (count >= 2) return count;
    }
  }
  return count;
}

function buildListingPathIndex(entries) {
  const counts = new Map();
  const budget = { checks: 0 };
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') continue;
    counts.set(entry.path, (counts.get(entry.path) || 0) + 1);
  }
  return {
    entries,
    counts,
    budget,
    hasAmbiguousPath(targetPath) {
      if ((counts.get(targetPath) || 0) >= 2) return true;
      if (typeof targetPath !== 'string' || !UNZIP_GLOB_META_RE.test(targetPath)) return false;
      return countUnzipPatternMatches(entries, targetPath, budget) >= 2;
    },
  };
}

async function listArchiveEntriesWithUnzip(archivePath) {
  try {
    const { stdout: listing } = await execFileAsync('/usr/bin/unzip', ['-l', archivePath], {
      timeout: 10000,
      maxBuffer: ADMISSION_LIMITS.archiveListingBufferBytes,
      encoding: 'utf8',
    });
    const entries = parseArchiveListing(listing, { message: PRESENTATION_ADMISSION_MESSAGE });
    return buildListingPathIndex(entries);
  } catch (error) {
    if (isChildProcessAdmissionError(error)) throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
    throw error;
  }
}

async function extractArchiveEntryData(
  archivePath,
  zipPath,
  ext,
  assets,
  archive = null,
  fallbackListing = null,
  archiveWildcardBudget = null
) {
  let expectedEntry = null;
  if (archive) {
    if (typeof archive.hasAmbiguousPath === 'function' && archive.hasAmbiguousPath(zipPath)) {
      throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
    }
    const exactEntry = archive.findEntry(zipPath);
    if (exactEntry) {
      expectedEntry = exactEntry;
      const readOptions = {
        maxOutputBytes: ADMISSION_LIMITS.presentationMediaEntryBytes,
        message: PRESENTATION_ADMISSION_MESSAGE,
      };
      try {
        const data = assertBufferWithinBudget(
          archive.readEntryAsync
            ? await archive.readEntryAsync(exactEntry, readOptions)
            : archive.readEntry(exactEntry, readOptions),
          ADMISSION_LIMITS.presentationMediaEntryBytes,
          PRESENTATION_ADMISSION_MESSAGE
        );
        return { data, outputTail: ext === '.key' ? getKeynoteArchiveEntryOutputTail(zipPath) : null };
      } catch (entryError) {
        if (!isUnsupportedZipEntryError(entryError)) throw entryError;
        // Fall through to /usr/bin/unzip only for unsupported ZIP compression methods.
      }
    } else if (ext === '.key') {
      const fallback = getUniqueKeynoteWildcardFallback(zipPath, assets);
      if (!fallback) {
        throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
      }
      const archiveMatches = archive.entries.filter(entry => (
        entry.path.startsWith('Data/')
        && hasEmbeddedMediaExtension(entry.path)
        && path.basename(entry.path).trim().endsWith(fallback.tail)
      ));
      if (archiveMatches.length !== 1) {
        throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
      }
      if (typeof archive.hasAmbiguousPath === 'function' && archive.hasAmbiguousPath(archiveMatches[0].path)) {
        throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
      }
      expectedEntry = archiveMatches[0];
      try {
        const data = assertBufferWithinBudget(
          archive.readEntry(archiveMatches[0], {
            maxOutputBytes: ADMISSION_LIMITS.presentationMediaEntryBytes,
            message: PRESENTATION_ADMISSION_MESSAGE,
          }),
          ADMISSION_LIMITS.presentationMediaEntryBytes,
          PRESENTATION_ADMISSION_MESSAGE
        );
        return { data, outputTail: getKeynoteArchiveEntryOutputTail(zipPath, fallback.tail) || fallback.tail };
      } catch (entryError) {
        if (!isUnsupportedZipEntryError(entryError)) throw entryError;
      }
    } else {
      throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
    }
  } else if (fallbackListing) {
    if (fallbackListing.hasAmbiguousPath(zipPath)) {
      throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
    }
    const exactCount = fallbackListing.counts.get(zipPath) || 0;
    let exactError = null;
    if (exactCount === 1) {
      try {
        const data = await readArchiveEntryData(archivePath, zipPath);
        return { data, outputTail: ext === '.key' ? getKeynoteArchiveEntryOutputTail(zipPath) : null };
      } catch (err) {
        if (
          ext !== '.key'
          || isParserAdmissionError(err)
          || err?.code === 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME'
        ) {
          throw err;
        }
        exactError = err;
      }
    }
    if (ext !== '.key') {
      throw Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
    }
    const fallback = getUniqueKeynoteWildcardFallback(zipPath, assets);
    if (!fallback) {
      throw exactError || Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
    }
    const listingMatches = fallbackListing.entries.filter(entry => (
      entry.path.startsWith('Data/')
      && hasEmbeddedMediaExtension(entry.path)
      && path.basename(entry.path).trim().endsWith(fallback.tail)
    ));
    if (listingMatches.length !== 1) {
      throw exactError || Object.assign(new Error('zip_entry_not_found'), { code: 'CRATE_ZIP_ENTRY_NOT_FOUND' });
    }
    if (
      fallbackListing.hasAmbiguousPath(listingMatches[0].path)
      || countUnzipPatternMatches(fallbackListing.entries, fallback.wildcardPath, fallbackListing.budget) !== 1
    ) {
      throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
    }
    const data = await readArchiveEntryData(archivePath, fallback.wildcardPath);
    return { data, outputTail: getKeynoteArchiveEntryOutputTail(zipPath, fallback.tail) || fallback.tail };
  }

  // Unsupported-compression fall-through from an open in-process archive must
  // still ensure /usr/bin/unzip -p matches strictly one member and returns the
  // exact admitted member's size and CRC-32.
  const verifyExpectedEntry = data => {
    if (expectedEntry && (data.length !== expectedEntry.size || computeCrc32(data) !== expectedEntry.crc32)) {
      throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
    }
    return data;
  };
  if (archive && countUnzipPatternMatches(archive.entries, zipPath, archiveWildcardBudget) >= 2) {
    throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
  }
  try {
    const data = verifyExpectedEntry(await readArchiveEntryData(archivePath, zipPath));
    return { data, outputTail: ext === '.key' ? getKeynoteArchiveEntryOutputTail(zipPath) : null };
  } catch (exactError) {
    if (
      ext !== '.key'
      || isParserAdmissionError(exactError)
      || exactError?.code === 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME'
    ) {
      throw exactError;
    }

    const fallback = getUniqueKeynoteWildcardFallback(zipPath, assets);
    if (!fallback) throw exactError;
    if (archive && countUnzipPatternMatches(archive.entries, fallback.wildcardPath, archiveWildcardBudget) !== 1) {
      throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
    }

    const data = verifyExpectedEntry(await readArchiveEntryData(archivePath, fallback.wildcardPath));
    return { data, outputTail: getKeynoteArchiveEntryOutputTail(zipPath, fallback.tail) || fallback.tail };
  }
}

async function readArchiveEntryData(archivePath, zipPath) {
  try {
    const { stdout: data } = await execFileAsync('/usr/bin/unzip', ['-p', archivePath, zipPath], {
      timeout: 30000,
      maxBuffer: ADMISSION_LIMITS.presentationMediaEntryBytes,
      encoding: 'buffer'
    });
    return assertBufferWithinBudget(
      data,
      ADMISSION_LIMITS.presentationMediaEntryBytes,
      PRESENTATION_ADMISSION_MESSAGE
    );
  } catch (error) {
    if (isChildProcessAdmissionError(error)) throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
    throw error;
  }
}

// Office Open XML files open through the asynchronous reader with the strict OPC
// checks; Keynote keeps the synchronous reader. Null when it is not a ZIP.
async function openPresentationArchive(filePath, ext) {
  const options = {
    maxFileBytes: ADMISSION_LIMITS.archiveFileBytes,
    maxEntries: ADMISSION_LIMITS.archiveEntries,
    maxTotalBytes: ADMISSION_LIMITS.archiveUncompressedBytes,
    message: PRESENTATION_ADMISSION_MESSAGE,
  };
  return OOXML_PRESENTATION_EXTENSIONS.has(ext)
    ? openZipArchiveAsync(filePath, { ...options, strictOpc: true })
    : openZipArchive(filePath, options);
}

class PowerPointParser extends BaseParser {
  /**
   * Extract embedded media metadata from a presentation file.
   *
   * Note: For PowerPoint/Keynote, 'path' is the internal ZIP path.
   * The 'exists' field is always true since the file exists in the archive.
   * Use extractToDirectory() to extract actual files.
   *
   * @param {string} filePath - Absolute path to the .pptx or .key file
   * @returns {Promise<Array<{path: string, source: string, exists: boolean, zipPath: string, size: number}>>}
   */
  async extractAssets(filePath, options = {}) {
    const ext = path.extname(filePath).toLowerCase();
    const assets = [];
    if (ext === '.ppt') return assets;

    // Determine which folder to look in
    const isOoxml = OOXML_PRESENTATION_EXTENSIONS.has(ext);
    const sourceType = isOoxml ? 'pptx-embedded' : 'keynote-embedded';
    // OPC part names compare case-insensitively; Keynote entry names do not.
    const isInMediaFolder = zipPath => isOoxml
      ? zipPath.toLowerCase().startsWith('ppt/media/')
      : zipPath.startsWith('Data/');

    // A Keynote document may be a folder; its own limits apply when it is opened.
    const isKeynoteBundle = ext === '.key' && isKeynoteDirectoryBundle(filePath);
    if (!isKeynoteBundle) {
      assertFileWithinBudget(
        filePath,
        ADMISSION_LIMITS.archiveFileBytes,
        PRESENTATION_ADMISSION_MESSAGE
      );
    }

    let archive = null;
    try {
      archive = isKeynoteBundle ? openKeynoteBundleArchive(filePath) : await openPresentationArchive(filePath, ext);

      let entries;
      let fallbackListing = null;
      if (archive) {
        entries = archive.entries;
      } else {
        // Fallback for non-standard/legacy fixtures: list ZIP contents via /usr/bin/unzip
        fallbackListing = await listArchiveEntriesWithUnzip(filePath);
        entries = fallbackListing.entries;
      }

      if (isOoxml) {
        const { inspectLinks, inspectLinksFromArchive } = require('./ooxml-links');
        // Only a file the ZIP reader does not recognize is read whole.
        const links = archive
          ? await inspectLinksFromArchive(archive, filePath)
          : inspectLinks(readFileWithinBudget(filePath, ADMISSION_LIMITS.localParserFileBytes, PRESENTATION_ADMISSION_MESSAGE), filePath);
        for (const linkedPath of new Set(links.map(link => link.resolvedPath))) {
          let exists = false;
          try { const stat = fs.lstatSync(linkedPath); exists = stat.isFile() && !stat.isSymbolicLink(); } catch (_) {}
          this.appendAsset(assets, { path: linkedPath, source: 'pptx-linked', exists }, PRESENTATION_ADMISSION_MESSAGE);
        }
      }
      // Null unless the document's own index says which Data/ media it uses.
      const keynoteEntriesInUse = ext === '.key' && archive ? await findKeynoteEntriesInUse(archive) : null;
      for (const entry of entries) {
        const fileSize = entry.size;
        const zipPath = entry.path;

        // Skip directory entries
        if (zipPath.endsWith('/')) continue;

        // Skip macOS metadata
        if (zipPath.includes('__MACOSX')) continue;
        if (path.basename(zipPath).startsWith('.')) continue;

        // Check file extension
        const fileExt = path.extname(zipPath).toLowerCase();
        if (!EMBEDDED_MEDIA_EXTENSIONS.has(fileExt)) continue;

        // Must be in the correct media folder
        if (!isInMediaFolder(zipPath)) continue;

        // Skip tiny files (likely placeholders)
        if (fileSize < 500) continue;

        // Skip Keynote's own thumbnails, theme assets and -small variants
        if (ext === '.key' && isKeynoteInternalMediaName(zipPath)) continue;

        const isAmbiguousPath = archive && typeof archive.hasAmbiguousPath === 'function'
          ? archive.hasAmbiguousPath(zipPath)
          : Boolean(fallbackListing && fallbackListing.hasAmbiguousPath(zipPath));
        if (isAmbiguousPath) {
          // Clear only embedded archive entries (preserve any validated pptx-linked entries)
          for (let idx = assets.length - 1; idx >= 0; idx -= 1) {
            if (assets[idx] && assets[idx].zipPath) assets.splice(idx, 1);
          }
          throw Object.assign(new Error('zip_ambiguous_entry_name'), { code: 'CRATE_ZIP_AMBIGUOUS_ENTRY_NAME' });
        }
        if (keynoteEntriesInUse && !keynoteEntriesInUse.has(zipPath)) continue;

        this.appendAsset(assets, {
          path: path.basename(zipPath),  // Filename only (internal)
          source: sourceType,
          exists: true,  // Always true — file exists in archive
          zipPath: zipPath,  // Full path within ZIP for extraction
          size: fileSize
        }, PRESENTATION_ADMISSION_MESSAGE);
      }
      assertEntriesWithinBudget(assets.filter(asset => asset.zipPath), {
        maxEntries: ADMISSION_LIMITS.presentationMediaEntries,
        maxEntryBytes: ADMISSION_LIMITS.presentationMediaEntryBytes,
        maxTotalBytes: ADMISSION_LIMITS.presentationMediaBytes,
        message: PRESENTATION_ADMISSION_MESSAGE,
      });
    } catch (e) {
      if (isParserAdmissionError(e) || e?.code === 'package_relationship_invalid') throw e;
      if (isZipStrictValidationError(e)) {
        throw Object.assign(new Error('invalid_relationship_archive'), { code: 'package_relationship_invalid', cause: e });
      }
      if (isChildProcessAdmissionError(e)) throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
      const message = formatEmbeddedMediaInspectionFailure(filePath);
      console.error(`[PowerPointParser] ${message}`);
      if (typeof options.onInspectionError === 'function') {
        try {
          options.onInspectionError({
            archivePath: filePath,
            message,
            source: sourceType
          });
        } catch (callbackError) {
          console.warn('[PowerPointParser] Embedded inspection error callback skipped');
        }
      }
    } finally {
      if (archive) await archive.close();
    }

    return this.deduplicateAssets(assets);
  }

  /**
   * Extract embedded media files to a directory.
   *
   * This is an ADDITIONAL method beyond the base interface.
   * Call this after extractAssets() to actually extract the files.
   *
   * @param {string} archivePath - Path to the .pptx or .key file
   * @param {string} destDir - Directory to extract files into
   * @param {Array<{zipPath: string}>} assets - Assets from extractAssets()
   * @returns {Promise<Array<{originalZipPath: string, extractedPath: string}>>}
   */
  async extractToDirectory(archivePath, destDir, assets, options = {}) {
    const ext = path.extname(archivePath).toLowerCase();
    if (ext === '.ppt') return [];
    const baseName = path.basename(archivePath, ext);
    const extracted = [];
    const seenPowerPointMedia = new Set();
    let extractedBytes = 0;

    const isKeynoteBundle = ext === '.key' && isKeynoteDirectoryBundle(archivePath);
    const writeBundleMedia = ext === '.key' && options.writeBundleMedia;
    if (writeBundleMedia && !isKeynoteBundle) throw new Error('Keynote master changed before media extraction');
    if (!isKeynoteBundle) {
      assertFileWithinBudget(
        archivePath,
        ADMISSION_LIMITS.archiveFileBytes,
        PRESENTATION_ADMISSION_MESSAGE
      );
    }
    assertEntriesWithinBudget(assets.filter(asset => asset.zipPath), {
      predicate: asset => Boolean(asset && asset.zipPath),
      maxEntries: ADMISSION_LIMITS.presentationMediaEntries,
      maxEntryBytes: ADMISSION_LIMITS.presentationMediaEntryBytes,
      maxTotalBytes: ADMISSION_LIMITS.presentationMediaBytes,
      sizeOf: asset => Number.isSafeInteger(asset && asset.size) ? asset.size : 0,
      message: PRESENTATION_ADMISSION_MESSAGE,
    });

    const outputRoot = ensureSafePackageDirectory(destDir);
    // Lists the output folder once for all extracted media instead of once per file.
    const packageWriter = createPackageDirectoryWriter(outputRoot, options.ownership);
    let archive = null;

    try {
      let fallbackListing = null;
      // Why no entry of this archive can be read; reported for each asset.
      let fallbackListingError = null;
      const archiveWildcardBudget = { checks: 0 };
      try {
        archive = isKeynoteBundle ? openKeynoteBundleArchive(archivePath) : await openPresentationArchive(archivePath, ext);
      } catch (openError) {
        if (!isZipStrictValidationError(openError)) throw openError;
        fallbackListingError = openError;
      }
      if (!archive && !fallbackListingError && assets.some(asset => asset && asset.zipPath)) {
        try {
          fallbackListing = await listArchiveEntriesWithUnzip(archivePath);
        } catch (listError) {
          if (isParserAdmissionError(listError)) throw listError;
          fallbackListingError = listError;
        }
      }

      for (const asset of assets) {
        if (!asset.zipPath) continue;

        try {
          if (!archive && fallbackListingError) throw fallbackListingError;
          const { data, outputTail } = await extractArchiveEntryData(
            archivePath,
            asset.zipPath,
            ext,
            assets,
            archive,
            fallbackListing,
            archiveWildcardBudget
          );
          extractedBytes += data.length;
          if (extractedBytes > ADMISSION_LIMITS.presentationMediaBytes) {
            throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
          }
          if (OOXML_PRESENTATION_EXTENSIONS.has(ext)) {
            const hash = crypto.createHash('md5').update(data).digest('hex');
            const fingerprint = `${data.length}:${hash}`;
            if (seenPowerPointMedia.has(fingerprint)) continue;
            seenPowerPointMedia.add(fingerprint);
          }

          // Generate output filename
          let outputName = outputTail || path.basename(asset.zipPath);

          // Strip Keynote's numeric suffix (e.g., "image-9073.jpg" → "image.jpg")
          if (ext === '.key') outputName = stripKeynoteNumericSuffix(outputName);

          // Prefix with presentation name to avoid collisions
          outputName = `${baseName} — ${outputName}`;

          let destPath;
          if (writeBundleMedia) {
            destPath = packageWriter.resolveUniquePath(outputName, { fallbackName: 'embedded-media' });
            await writeBundleMedia(destPath, data);
          } else {
            destPath = packageWriter.writeFile(outputName, data, { fallbackName: 'embedded-media' });
          }
          extracted.push({
            originalZipPath: asset.zipPath,
            extractedPath: destPath
          });
        } catch (e) {
          if ((options.ownership && (options.ownership.failed || e.code === 'EMFILE')) ||
              writeBundleMedia || isParserAdmissionError(e)) throw e;
          const message = formatEmbeddedMediaExtractionFailure(archivePath, asset.zipPath);
          console.error(`[PowerPointParser] ${message}`);
          if (typeof options.onExtractionError === 'function') {
            try {
              options.onExtractionError({
                archivePath,
                zipPath: asset.zipPath,
                asset,
                message
              });
            } catch (callbackError) {
              console.warn('[PowerPointParser] Embedded extraction error callback skipped');
            }
          }
        }
      }
    } catch (error) {
      if (isParserAdmissionError(error) && !writeBundleMedia && !options.ownership) {
        removeCreatedPackageFiles(outputRoot, extracted.map(item => item.extractedPath));
      }
      throw error;
    } finally {
      if (archive) await archive.close();
    }

    return extracted;
  }

  static get extensions() {
    return ['.pptx', '.pptm', '.ppt', '.key'];
  }

  static get displayName() {
    return 'PowerPoint / Keynote';
  }
}

// ---- Legacy binary .ppt (OLE2 / Compound File Binary) ----
//
// Reads external media links from the CString atoms (0x0FBA, UTF-16LE) of the
// "PowerPoint Document" stream. Quick Package deliberately does not use this:
// extractAssets() returns no assets for .ppt.
//
// Only the allocation tables, the directory and that one stream are read, by
// position, so embedded pictures are never loaded. Every chain is bounded by
// the file's sector count and rejects a repeated sector.

const CFB_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const CFB_MAX_REGULAR_SECTOR = 0xfffffffa;
const CFB_END_OF_CHAIN = 0xfffffffe;
const CFB_MINI_SECTOR_BYTES = 64;
const CFB_MINI_STREAM_CUTOFF = 4096;
const CFB_MAX_DIRECTORY_ENTRIES = 16384;
const CFB_READ_WINDOW_BYTES = 256 * 1024;
const PPT_MAX_RECORDS = 2_000_000;
const PPT_MAX_RECORD_DEPTH = 64;
const PPT_CSTRING = 0x0fba;
const PPT_HYPERLINK_CONTAINER = 0x0fd7;
// ExVideo, ExAviMovie, ExMCIMovie, ExMIDIAudio and ExWAVAudioLink containers:
// their CString is the linked file's path, so a relative name there is a real
// reference.
const PPT_LINKED_MEDIA_CONTAINERS = new Set([0x1005, 0x1006, 0x1007, 0x100d, 0x1010]);
// Elsewhere a CString can be any text (tags, comments, sound names), so only an
// absolute path to a known asset type counts.
const PPT_LINKED_ASSET_EXTENSIONS = new Set([
  ...EMBEDDED_MEDIA_EXTENSIONS,
  '.ai', '.psd', '.psb', '.webm', '.aif', '.aiff', '.mid', '.midi', '.mpg', '.mpeg', '.wma',
  '.ttf', '.otf', '.woff', '.woff2',
]);

function invalidLegacyPresentation(reason) {
  return Object.assign(new Error(reason), { code: 'legacy_presentation_invalid' });
}

async function readLegacyBytes(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) throw invalidLegacyPresentation('cfb_truncated');
    offset += bytesRead;
  }
  return buffer;
}

// Follows an allocation table to its end marker and returns the first `count`
// sectors, or all of them when count is null. Sectors allocated beyond `count`
// are valid but unused; they are still followed, so a chain that repeats a
// sector or points at a reserved, free or out-of-range one is refused wherever
// that happens. An empty stream has no chain, whatever its start sector says.
function followCfbChain(table, start, limit, count = null) {
  const chain = [];
  if (count === 0) return chain;
  const seen = new Uint8Array(limit);
  let sector = start;
  while (sector !== CFB_END_OF_CHAIN) {
    if (sector >= limit || sector >= table.length || seen[sector]) {
      throw invalidLegacyPresentation('cfb_invalid_chain');
    }
    seen[sector] = 1;
    if (count === null || chain.length < count) chain.push(sector);
    sector = table[sector];
  }
  if (count !== null && chain.length < count) throw invalidLegacyPresentation('cfb_invalid_chain');
  return chain;
}

// A stream as a list of equally sized blocks at absolute file positions, read
// through one forward window; adjacent blocks are fetched together.
function createCfbStream(handle, positions, blockBytes, size) {
  let windowStart = 0;
  let window = Buffer.alloc(0);
  return {
    size,
    blockPosition: index => positions[index],
    async read(offset, length) {
      if (offset < windowStart || offset + length > windowStart + window.length) {
        const end = Math.min(size, offset + Math.max(length, CFB_READ_WINDOW_BYTES));
        const parts = [];
        for (let at = offset; at < end;) {
          const index = Math.floor(at / blockBytes);
          const inBlock = at % blockBytes;
          let blocks = 1;
          while ((index + blocks) * blockBytes < end && positions[index + blocks] === positions[index] + blocks * blockBytes) {
            blocks += 1;
          }
          const take = Math.min(blocks * blockBytes - inBlock, end - at);
          parts.push(await readLegacyBytes(handle, positions[index] + inBlock, take));
          at += take;
        }
        window = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        windowStart = offset;
      }
      return window.subarray(offset - windowStart, offset - windowStart + length);
    },
  };
}

async function openPowerPointDocumentStream(handle, fileSize, header) {
  const version = header.readUInt16LE(26);
  const sectorShift = header.readUInt16LE(30);
  if (
    header.readUInt16LE(28) !== 0xfffe
    || !((version === 3 && sectorShift === 9) || (version === 4 && sectorShift === 12))
    || header.readUInt16LE(32) !== 6
    || header.readUInt32LE(56) !== CFB_MINI_STREAM_CUTOFF
  ) {
    throw invalidLegacyPresentation('cfb_invalid_header');
  }
  const sectorBytes = 1 << sectorShift;
  const sectorCount = Math.max(0, Math.ceil(fileSize / sectorBytes) - 1);
  const sectorPosition = sector => (sector + 1) * sectorBytes;
  const readSector = sector => {
    if (sector >= sectorCount) throw invalidLegacyPresentation('cfb_invalid_chain');
    return readLegacyBytes(handle, sectorPosition(sector), sectorBytes);
  };

  // FAT sector list: 109 entries in the header, the rest through DIFAT sectors.
  const fatCount = header.readUInt32LE(44);
  const idsPerSector = sectorBytes / 4;
  if (fatCount === 0 || fatCount > Math.ceil(sectorCount / idsPerSector) + 1) {
    throw invalidLegacyPresentation('cfb_invalid_fat');
  }
  const fatSectors = [];
  const seenSectors = new Set();
  const addFatSectors = (source, start, ids) => {
    for (let i = 0; i < ids && fatSectors.length < fatCount; i += 1) {
      const sector = source.readUInt32LE(start + i * 4);
      if (sector >= sectorCount || seenSectors.has(sector)) throw invalidLegacyPresentation('cfb_invalid_fat');
      seenSectors.add(sector);
      fatSectors.push(sector);
    }
  };
  addFatSectors(header, 76, 109);
  // Each DIFAT sector adds at least one FAT sector, so this loop ends. The last
  // one read must carry the end marker.
  for (let difat = header.readUInt32LE(68); fatSectors.length < fatCount;) {
    if (seenSectors.has(difat)) throw invalidLegacyPresentation('cfb_invalid_chain');
    const sector = await readSector(difat);
    seenSectors.add(difat);
    addFatSectors(sector, 0, idsPerSector - 1);
    difat = sector.readUInt32LE(sectorBytes - 4);
    if (fatSectors.length === fatCount && difat !== CFB_END_OF_CHAIN) throw invalidLegacyPresentation('cfb_invalid_chain');
  }
  const loadTable = async sectors => {
    const table = new Uint32Array(sectors.length * idsPerSector);
    for (let i = 0; i < sectors.length; i += 1) {
      const sector = await readSector(sectors[i]);
      for (let j = 0; j < idsPerSector; j += 1) table[i * idsPerSector + j] = sector.readUInt32LE(j * 4);
    }
    return table;
  };
  const fat = await loadTable(fatSectors);
  const openRegular = (start, size) => {
    if (size > sectorCount * sectorBytes) throw invalidLegacyPresentation('cfb_invalid_stream_size');
    const chain = followCfbChain(fat, start, sectorCount, Math.ceil(size / sectorBytes));
    return createCfbStream(handle, chain.map(sectorPosition), sectorBytes, size);
  };

  const directorySectors = followCfbChain(fat, header.readUInt32LE(48), sectorCount);
  const entryCount = directorySectors.length * (sectorBytes / 128);
  if (entryCount === 0 || entryCount > CFB_MAX_DIRECTORY_ENTRIES) throw invalidLegacyPresentation('cfb_invalid_directory');
  const directory = createCfbStream(handle, directorySectors.map(sectorPosition), sectorBytes, entryCount * 128);
  const readEntry = async id => {
    const raw = await directory.read(id * 128, 128);
    const nameBytes = raw.readUInt16LE(64);
    return {
      name: raw.toString('utf16le', 0, Math.max(0, Math.min(nameBytes, 64) - 2)).toUpperCase(),
      type: raw[66],
      siblings: [raw.readUInt32LE(68), raw.readUInt32LE(72)],
      child: raw.readUInt32LE(76),
      start: raw.readUInt32LE(116),
      size: version === 3 ? raw.readUInt32LE(120) : Number(raw.readBigUInt64LE(120)),
    };
  };
  const root = await readEntry(0);
  if (root.type !== 5) throw invalidLegacyPresentation('cfb_invalid_directory');

  // Only the root storage's own entries: an embedded presentation in a nested
  // storage has a stream of the same name.
  let found = null;
  const visited = new Set();
  const pending = [root.child];
  while (pending.length > 0 && !found) {
    const id = pending.pop();
    if (id > CFB_MAX_REGULAR_SECTOR) continue;
    if (id >= entryCount || visited.has(id)) throw invalidLegacyPresentation('cfb_invalid_directory');
    visited.add(id);
    const entry = await readEntry(id);
    if (entry.type === 2 && entry.name === 'POWERPOINT DOCUMENT') found = entry;
    pending.push(...entry.siblings);
  }
  if (!found) throw invalidLegacyPresentation('ppt_document_stream_missing');
  if (found.size >= CFB_MINI_STREAM_CUTOFF) return openRegular(found.start, found.size);

  const miniFat = await loadTable(followCfbChain(fat, header.readUInt32LE(60), sectorCount));
  const miniStream = openRegular(root.start, root.size);
  const chain = followCfbChain(
    miniFat,
    found.start,
    Math.floor(root.size / CFB_MINI_SECTOR_BYTES),
    Math.ceil(found.size / CFB_MINI_SECTOR_BYTES)
  );
  const positions = chain.map(sector => {
    const offset = sector * CFB_MINI_SECTOR_BYTES;
    return miniStream.blockPosition(Math.floor(offset / sectorBytes)) + offset % sectorBytes;
  });
  return createCfbStream(handle, positions, CFB_MINI_SECTOR_BYTES, found.size);
}

// Calls visit(text, parentType) for each CString atom outside a hyperlink.
async function walkPowerPointStrings(stream, visit) {
  const containers = [{ type: 0, end: stream.size }];
  let offset = 0;
  let records = 0;
  while (containers.length > 0) {
    const parent = containers[containers.length - 1];
    if (parent.end - offset < 8) {
      offset = parent.end;
      containers.pop();
      continue;
    }
    records += 1;
    if (records > PPT_MAX_RECORDS) throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
    const header = await stream.read(offset, 8);
    const isContainer = (header[0] & 0x0f) === 0x0f;
    const type = header.readUInt16LE(2);
    const end = offset + 8 + header.readUInt32LE(4);
    offset += 8;
    if (end > parent.end) throw invalidLegacyPresentation('ppt_invalid_record');
    if (isContainer && type !== PPT_HYPERLINK_CONTAINER) {
      if (containers.length > PPT_MAX_RECORD_DEPTH) throw invalidLegacyPresentation('ppt_record_depth');
      containers.push({ type, end });
      continue;
    }
    const length = end - offset;
    if (type === PPT_CSTRING && !isContainer && length > 0 && length % 2 === 0 && length <= ADMISSION_LIMITS.parserReferencePathBytes) {
      visit((await stream.read(offset, length)).toString('utf16le').replace(/\0+$/, ''), parent.type);
    }
    offset = end;
  }
}

// Returns the absolute path a CString refers to, null when it is not a file
// reference, or throws when it is one Crate cannot resolve locally (remote host,
// Windows or classic Mac OS path).
function resolvePowerPointString(documentPath, text, parentType) {
  const inMediaContainer = PPT_LINKED_MEDIA_CONTAINERS.has(parentType);
  const isFileUri = /^file:/i.test(text);
  const isAbsolute = text.startsWith('/') && !text.startsWith('//');
  if (!text || (!inMediaContainer && !isFileUri && !isAbsolute)) return null;
  const { resolveLocalTarget } = require('./ooxml-links');
  // "Macintosh HD:Folder:clip.mov" must not become a relative file name.
  if (!isFileUri && !isAbsolute && text.includes(':')) throw invalidLegacyPresentation('ppt_unsupported_link');
  // A plain path here is not a URI: '%', '#' and '?' are file name characters.
  const resolved = isAbsolute && !/[\x00-\x1f]/.test(text)
    ? path.normalize(text)
    : resolveLocalTarget(documentPath, text);
  if (!inMediaContainer && !PPT_LINKED_ASSET_EXTENSIONS.has(path.extname(resolved).toLowerCase())) return null;
  return resolved;
}

/**
 * List the external files a legacy binary .ppt links through CString atoms.
 *
 * Returns null when the file is not an OLE2 container, so a caller keeps its
 * existing fallback. Throws ParserAdmissionError on a size, record or reference
 * limit and an error with code 'legacy_presentation_invalid' for a corrupt
 * container. Reads only; nothing is extracted.
 *
 * @param {string} filePath - Absolute path to the .ppt file
 * @param {{onUnresolvedLink?: function(string): void}} [options] - called with
 *   each media link that is not a local path (remote, Windows, classic Mac OS)
 * @returns {Promise<string[]|null>} unique absolute paths in document order
 */
async function inspectLegacyPowerPointLinks(filePath, options = {}) {
  const noFollow = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
  let handle = null;
  try {
    try {
      handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow);
    } catch (error) {
      if (error && error.code === 'ELOOP') throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
      throw error;
    }
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > ADMISSION_LIMITS.localParserFileBytes) {
      throw admissionError(PRESENTATION_ADMISSION_MESSAGE);
    }
    if (stats.size < CFB_SIGNATURE.length) return null;
    const signature = await readLegacyBytes(handle, 0, CFB_SIGNATURE.length);
    if (!signature.equals(CFB_SIGNATURE)) return null;

    const header = await readLegacyBytes(handle, 0, 512);
    const stream = await openPowerPointDocumentStream(handle, stats.size, header);
    const references = [];
    const seen = new Set();
    await walkPowerPointStrings(stream, (text, parentType) => {
      let resolved;
      try {
        resolved = resolvePowerPointString(filePath, text, parentType);
      } catch (_) {
        if (typeof options.onUnresolvedLink === 'function') options.onUnresolvedLink(text);
        return;
      }
      if (!resolved || seen.has(resolved)) return;
      seen.add(resolved);
      appendReferenceWithinBudget(references, { path: resolved }, { message: PRESENTATION_ADMISSION_MESSAGE });
    });
    return references.map(reference => reference.path);
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = { PowerPointParser, inspectLegacyPowerPointLinks };
