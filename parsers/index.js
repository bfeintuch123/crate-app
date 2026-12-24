/**
 * Crate v2.0 — Parser Registry & Orchestrator
 *
 * Main entry point for the v2.0 parser system.
 *
 * Exports:
 *   - getParser(filePath): Returns the correct parser for a file extension
 *   - packageMasterFile(filePath, outputDir, options): Core packaging orchestrator
 *   - SUPPORTED_EXTENSIONS: Array of all handled file extensions
 *
 * Usage:
 *   const { getParser, packageMasterFile, SUPPORTED_EXTENSIONS } = require('./parsers');
 *
 *   // Get parser for a specific file
 *   const parser = getParser('/path/to/file.ai');
 *   const assets = await parser.extractAssets('/path/to/file.ai');
 *
 *   // Or use the full orchestrator
 *   const result = await packageMasterFile('/path/to/file.ai', '/output/folder');
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { isParserAdmissionError } = require('./admission-budgets');
const { isGatedFontName } = require('./font-handoff');
const {
  assertSafeCopySource,
  captureDirectoryBundleIdentity,
  copyDirectoryBundleIntoPackage,
  isInsideRealDirectory,
  isSameDirectoryBundleIdentity,
  removeCreatedBundleEntries,
  createPackageDirectoryWriter,
  ensureSafePackageDirectory,
  removeCreatedPackageFiles,
  sanitizePackageFileName,
} = require('./package-safety');

// Import all parsers
const { AIParser } = require('./ai');
const { PSDParser } = require('./psd');
const { InDesignParser } = require('./indesign');
const { PowerPointParser } = require('./powerpoint');
const { PremiereParser } = require('./premiere');
const { AfterEffectsParser } = require('./aftereffects');
const { FigmaParser } = require('./figma');

// Parser registry: maps file extensions to parser classes
const PARSER_REGISTRY = {
  // Adobe Illustrator
  '.ai': AIParser,
  '.ait': AIParser,

  // Adobe Photoshop
  '.psd': PSDParser,
  '.psb': PSDParser,

  // Adobe InDesign
  '.indd': InDesignParser,
  '.idml': InDesignParser,

  // Adobe Premiere Pro
  '.prproj': PremiereParser,

  // Adobe After Effects
  '.aep': AfterEffectsParser,
  '.aet': AfterEffectsParser,

  // PowerPoint / Keynote
  '.pptx': PowerPointParser,
  '.pptm': PowerPointParser,
  '.ppt': PowerPointParser,
  '.key': PowerPointParser,

  // Figma (URL-based, handled specially)
  '.fig': FigmaParser
};

// All supported file extensions
const SUPPORTED_EXTENSIONS = Object.keys(PARSER_REGISTRY);

function isArchiveEmbeddedAsset(asset) {
  if (!asset || typeof asset !== 'object') return false;
  if (typeof asset.zipPath === 'string' && asset.zipPath.length > 0) return true;
  return asset.source === 'pptx-embedded' || asset.source === 'keynote-embedded';
}

/**
 * Get the appropriate parser for a file based on its extension.
 *
 * @param {string} filePath - Path to the file (or just the extension with dot)
 * @returns {BaseParser|null} - Parser instance, or null if no parser exists
 */
function getParser(filePath) {
  const ext = path.extname(filePath).toLowerCase();

  const ParserClass = PARSER_REGISTRY[ext];
  if (!ParserClass) return null;

  return new ParserClass();
}

/**
 * Check if a file extension is supported.
 *
 * @param {string} extOrPath - File extension (with dot) or file path
 * @returns {boolean}
 */
function isSupported(extOrPath) {
  const ext = extOrPath.startsWith('.') ? extOrPath.toLowerCase() : path.extname(extOrPath).toLowerCase();
  return PARSER_REGISTRY.hasOwnProperty(ext);
}

/**
 * Get parser info (display name, status) for a file extension.
 *
 * @param {string} extOrPath - File extension or file path
 * @returns {{displayName: string, extensions: string[], implemented: boolean}|null}
 */
function getParserInfo(extOrPath) {
  const ext = extOrPath.startsWith('.') ? extOrPath.toLowerCase() : path.extname(extOrPath).toLowerCase();
  const ParserClass = PARSER_REGISTRY[ext];

  if (!ParserClass) return null;

  // Check if the parser is a stub by trying to create and call it
  let implemented = true;
  try {
    const instance = new ParserClass();
    // If extractAssets throws an Error that says "not yet implemented" or "requires:",
    // it's a stub
    // We can't actually call it here, so check for known stub classes
    if (ParserClass === FigmaParser) {
      implemented = false;
    }
  } catch (e) {
    implemented = false;
  }

  return {
    displayName: ParserClass.displayName,
    extensions: ParserClass.extensions,
    implemented
  };
}

/**
 * Core v2.0 orchestrator: package a master design file with all its linked assets.
 *
 * @param {string} filePath - Absolute path to the master design file
 * @param {string} outputDir - Directory to copy files into
 * @param {Object} options - Configuration options
 * @param {boolean} [options.flat=false] - If true, copy all files to root of outputDir.
 *                                         If false, preserve relative folder structure.
 * @param {boolean} [options.includeEmbedded=true] - For PowerPoint/Keynote, extract embedded media
 * @param {boolean} [options.skipMissing=true] - Continue even if linked assets don't exist
 * @param {function} [options.onProgress] - Callback: ({stage, current, total, file}) => void
 *
 * @returns {Promise<{
 *   masterFile: string,
 *   assetsFound: number,
 *   assetsCopied: number,
 *   assetsMissing: Array<{path: string, source: string}>,
 *   outputDir: string,
 *   files: Array<{original: string, copied: string, source: string}>
 * }>}
 */
// Quick Package has no review step, so no font can receive the include choice
// or per-font licence confirmation that the font gate requires. A font a
// document only links is therefore never copied here; it is reported instead.
const QUICK_PACKAGE_FONT_LINK_MESSAGE = 'This presentation links a font file. Quick Package can\'t include font files. ' +
  'Use a Crate project and Package Review to add fonts.';

// Judged by the source name and by the name it would be written under.
function isGatedFontAsset(asset) {
  if (!asset || typeof asset.path !== 'string') return false;
  return isGatedFontName(asset.path) || isGatedFontName(sanitizePackageFileName(path.basename(asset.path), 'asset'));
}

async function packageMasterFile(filePath, outputDir, options = {}) {
  const {
    flat = false,
    includeEmbedded = true,
    skipMissing = true,
    onProgress = null
  } = options;

  const result = {
    masterFile: filePath,
    assetsFound: 0,
    assetsCopied: 0,
    assetsMissing: [],
    outputDir: outputDir,
    files: []
  };

  // Validate input file exists
  if (!fs.existsSync(filePath)) {
    throw new Error(`Master file not found: ${filePath}`);
  }

  // Get the appropriate parser
  const parser = getParser(filePath);
  if (!parser) {
    throw new Error(`No parser available for file type: ${path.extname(filePath)}`);
  }
  let bundle = null;
  if (path.extname(filePath).toLowerCase() === '.key' && fs.lstatSync(filePath).isDirectory()) {
    const { listKeynoteDirectoryBundle, verifyKeynoteBundle } = require('./keynote-iwa');
    bundle = listKeynoteDirectoryBundle(filePath).identity;
    if (isInsideRealDirectory(fs.realpathSync(bundle.root), outputDir)) {
      throw new Error('Package output folder is inside the source bundle');
    }
    if (!await verifyKeynoteBundle(filePath)) throw new Error('Keynote bundle is unavailable');
  } else {
    assertSafeCopySource(filePath);
  }

  const outputRoot = ensureSafePackageDirectory(outputDir);

  // Report progress: starting
  if (onProgress) {
    onProgress({ stage: 'extracting', current: 0, total: 0, file: filePath });
  }

  // Extract assets
  let assets;
  let archiveInspectionFailed = false;
  try {
    assets = await parser.extractAssets(filePath, {
      onInspectionError: (failure) => {
        archiveInspectionFailed = true;
        result.assetsMissing.push({
          path: failure && failure.message ? failure.message : `Could not inspect embedded media in ${path.basename(filePath)}.`,
          source: failure && failure.source ? failure.source : 'embedded'
        });
      }
    });
  } catch (e) {
    if (isParserAdmissionError(e)) throw e;
    // Parser threw an error (likely a stub)
    throw new Error(`Parser error for ${path.basename(filePath)}: ${e.message}`);
  }

  if (bundle && archiveInspectionFailed) throw new Error('Could not inspect Keynote bundle media');
  result.assetsFound = assets.length;
  if (['.pptx', '.pptm'].includes(path.extname(filePath).toLowerCase()) && assets.some(asset => asset.source === 'pptx-linked')) {
    // Every external link must be rewritten to a packaged copy, so a linked
    // font cannot be skipped here without leaving a broken absolute link.
    if (assets.some(asset => asset.source === 'pptx-linked' && isGatedFontAsset(asset))) {
      throw new Error(QUICK_PACKAGE_FONT_LINK_MESSAGE);
    }
    const { readFileWithinBudget, ADMISSION_LIMITS } = require('./admission-budgets');
    const { rewriteLinks } = require('./ooxml-links');
    const source = readFileWithinBudget(filePath, ADMISSION_LIMITS.localParserFileBytes, 'Presentation is too large to package safely.');
    const replacements = Object.create(null);
    try {
      // One writer for every file this block writes: each destination folder is
      // listed once instead of once per file. Embedded media below is written by
      // the parser afterwards, with its own fresh listing.
      const packageWriter = createPackageDirectoryWriter(outputRoot, options.ownership);
      for (const asset of assets.filter(item => item.source === 'pptx-linked')) {
        if (!asset.exists) throw new Error('A linked presentation asset is unavailable.');
        const copied = await packageWriter.copyFile(asset.path, path.basename(asset.path));
        result.files.push({ original: asset.path, copied, source: asset.source });
        result.assetsCopied++;
        replacements[asset.path] = path.relative(outputRoot, copied).split(path.sep).map(encodeURIComponent).join('/');
      }
      const rewritten = rewriteLinks(source, filePath, replacements);
      const master = packageWriter.writeFile(path.basename(filePath), rewritten);
      result.files.unshift({ original: filePath, copied: master, source: 'master' });
      if (includeEmbedded && parser.extractToDirectory) {
        const failures = [];
        const extracted = await parser.extractToDirectory(filePath, outputRoot, assets,
          { ownership: options.ownership, onExtractionError: failure => failures.push(failure) });
        for (const item of extracted) {
          result.assetsCopied++;
          result.files.push({ original: `${filePath}!${item.originalZipPath}`, copied: item.extractedPath, source: 'embedded' });
        }
        if (failures.length) throw new Error('Presentation media could not be packaged.');
      }
      if (onProgress) onProgress({ stage: 'complete', current: result.assetsCopied, total: result.assetsFound, file: null });
      return result;
    } catch (error) {
      if (!options.ownership) removeCreatedPackageFiles(outputRoot, result.files.map(item => item.copied));
      throw error;
    }
  }


  let bundleCopy = null, transaction = null;
  const standaloneMedia = [];
  try {
  // Copy master file to output directory
  const masterFileName = path.basename(filePath);
  // One writer for the master and every linked asset: each destination folder
  // is listed once instead of once per file. Embedded media below is written by
  // the parser afterwards, with its own fresh listing.
  const packageWriter = createPackageDirectoryWriter(outputRoot, options.ownership);
  let masterDestPath;
  if (bundle) {
    // Electron owns the private staging transaction and its crash cleanup.
    // Standalone callers use the same verified copy steps in this process.
    transaction = options.createBundleTransaction?.();
    if (transaction) {
      const destination = packageWriter.resolveUniquePath(masterFileName);
      masterDestPath = transaction.prepare(path.basename(destination));
      await transaction.materializeBundle(masterDestPath, bundle);
    } else {
      bundleCopy = copyDirectoryBundleIntoPackage(filePath, outputRoot, masterFileName, { expectedIdentity: bundle });
      masterDestPath = bundleCopy.finalPath;
    }
  } else {
    masterDestPath = await packageWriter.copyFile(filePath, masterFileName, {
      fallbackName: masterFileName || 'master-file'
    });
  }
  result.files.push({
    original: filePath,
    copied: masterDestPath,
    source: 'master'
  });

  // Report progress: copying assets
  if (onProgress) {
    onProgress({ stage: 'copying', current: 0, total: assets.length, file: masterFileName });
  }

  // Reference directory for relative paths (parent of master file)
  const masterDir = path.dirname(filePath);

  // Copy each linked asset
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];

    if (onProgress) {
      onProgress({ stage: 'copying', current: i + 1, total: assets.length, file: path.basename(asset.path) });
    }

    if (isArchiveEmbeddedAsset(asset)) {
      continue;
    }

    if (isGatedFontAsset(asset)) {
      // Present only when a font was skipped, so ordinary results keep their shape.
      if (!result.fontsNotIncluded) result.fontsNotIncluded = [];
      result.fontsNotIncluded.push({ name: path.basename(asset.path), reason: 'quick-package' });
      continue;
    }

    // Handle missing assets
    if (!asset.exists) {
      result.assetsMissing.push({ path: asset.path, source: asset.source });
      if (!skipMissing) {
        throw new Error(`Linked asset not found: ${asset.path}`);
      }
      console.warn(`[packageMasterFile] Missing asset: ${asset.path}`);
      continue;
    }

    // Determine destination path
    let destName;
    let preserveRelativePath = false;
    if (flat) {
      // Flat mode: all files in root of outputDir
      destName = path.basename(asset.path);
    } else {
      // Preserve relative structure
      // Calculate path relative to master file's directory
      const relativePath = path.relative(masterDir, asset.path);

      // If the asset is outside the master's directory tree (starts with ..),
      // fall back to flat mode for that file
      if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        destName = path.basename(asset.path);
      } else {
        destName = relativePath;
        preserveRelativePath = true;
      }
    }

    // Copy the file
    try {
      const destPath = await packageWriter.copyFile(asset.path, destName, {
        preserveRelativePath,
        fallbackName: path.basename(asset.path) || 'asset'
      });
      result.assetsCopied++;
      result.files.push({
        original: asset.path,
        copied: destPath,
        source: asset.source
      });
    } catch (e) {
      if (options.ownership && (options.ownership.failed || e.code === 'EMFILE')) throw e;
      if (!skipMissing || isParserAdmissionError(e)) throw e;
      console.error(`[packageMasterFile] Failed to copy ${asset.path}: ${e.message}`);
      result.assetsMissing.push({ path: asset.path, source: asset.source });
    }
  }

  // For PowerPoint/Keynote, also extract embedded media if requested
  if (includeEmbedded && parser.extractToDirectory && !archiveInspectionFailed) {
    try {
      const extracted = await parser.extractToDirectory(bundle ? masterDestPath : filePath, outputRoot, assets, {
        ownership: options.ownership,
        // Record the exclusively created file before writing any private media.
        writeBundleMedia: bundle ? async (file, data) => {
          if (transaction) {
            const output = transaction.prepare(path.relative(outputRoot, file));
            await transaction.materializeDirectBuffer(output, data);
          } else {
            const handle = await fs.promises.open(file, 'wx', 0o600);
            try {
              const { dev, ino } = await handle.stat({ bigint: true });
              standaloneMedia.push({ path: file, dev, ino, directory: false });
              await handle.writeFile(data);
            } finally { await handle.close(); }
          }
        } : undefined,
        onExtractionError: (failure) => {
          result.assetsMissing.push({
            path: failure && failure.message ? failure.message : `Could not extract embedded media from ${path.basename(filePath)}.`,
            source: failure && failure.asset && failure.asset.source ? failure.asset.source : 'embedded'
          });
        }
      });

      for (const item of extracted) {
        result.assetsCopied++;
        result.files.push({
          original: `${filePath}!${item.originalZipPath}`,
          copied: item.extractedPath,
          source: 'embedded'
        });
      }
    } catch (e) {
      if (bundle || (options.ownership && (options.ownership.failed || e.code === 'EMFILE'))) throw e;
      if (isParserAdmissionError(e)) throw e;
      console.warn(`[packageMasterFile] Could not extract embedded media from ${path.basename(filePath)}.`);
    }
  }

  if (bundle) {
    if (transaction) await transaction.verifyBundles();
    else bundleCopy.verify();
    if (!isSameDirectoryBundleIdentity(bundle, captureDirectoryBundleIdentity(filePath))) {
      throw new Error('Keynote bundle changed while it was packaged');
    }
  }

  // Report progress: done
  if (onProgress) {
    onProgress({ stage: 'complete', current: result.assetsCopied, total: result.assetsFound, file: null });
  }

  return result;
  } catch (error) {
    bundleCopy?.cleanup();
    if (bundle) removeCreatedBundleEntries(standaloneMedia);
    else if (!options.ownership) removeCreatedPackageFiles(outputRoot, result.files.map(item => item.copied));
    throw error;
  }
}

module.exports = {
  getParser,
  isSupported,
  getParserInfo,
  packageMasterFile,
  SUPPORTED_EXTENSIONS,

  // Also export individual parser classes for direct use
  AIParser,
  PSDParser,
  InDesignParser,
  PowerPointParser,
  PremiereParser,
  AfterEffectsParser,
  FigmaParser
};
