'use strict';

// Synthetic golden designer fixture builder and disk-output verifier shared by
// the Tier 1 real-Electron E2E smoke test and its CI contract test.
// Contains zero private client files; creates and cleans up isolated temp dirs.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agPsd = require('ag-psd');

// Minimal valid 1x1 RGBA PNG bytes (strictly deterministic, zero external assets).
const TINY_PNG_HERO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_EMBEDDED = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function createGoldenPsdBuffer({ externalFullPath, externalFileName = 'Hero.png', embeddedName = 'embedded-badge.png', embeddedBytes = TINY_PNG_EMBEDDED }) {
  const linkedId = '11111111-1111-4111-8111-111111111111';
  const embeddedId = '22222222-2222-4222-8222-222222222222';
  const children = [
    {
      name: 'Linked Hero Photo',
      placedLayer: {
        id: linkedId,
        type: 'raster',
        transform: [0, 0, 1, 0, 1, 1, 0, 1],
        width: 1,
        height: 1,
      },
    },
    {
      name: 'Embedded Badge',
      placedLayer: {
        id: embeddedId,
        type: 'raster',
        transform: [0, 0, 1, 0, 1, 1, 0, 1],
        width: 1,
        height: 1,
      },
    },
  ];
  const linkedFiles = [
    {
      id: linkedId,
      name: externalFileName,
      childDocumentID: '',
      linkedFile: {
        fileSize: TINY_PNG_HERO.length,
        name: externalFileName,
        fullPath: externalFullPath,
        originalPath: externalFullPath,
        relativePath: `links/${externalFileName}`,
      },
    },
    {
      id: embeddedId,
      name: embeddedName,
      data: Buffer.from(embeddedBytes),
    },
  ];
  return Buffer.from(agPsd.writePsdBuffer({
    width: 4,
    height: 4,
    channels: 3,
    bitsPerChannel: 8,
    colorMode: 3,
    children,
    linkedFiles,
  }));
}

function createTier1Fixture({ baseTmpDir = os.tmpdir() } = {}) {
  const rootDir = fs.mkdtempSync(path.join(baseTmpDir, 'crate-t1-'));
  const sourceDir = path.join(rootDir, 'source-files');
  const linksDir = path.join(sourceDir, 'links');
  const packageOutDir = path.join(rootDir, 'package-out');
  const userDataDir = path.join(rootDir, 'user-data');

  fs.mkdirSync(linksDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(packageOutDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

  const heroPath = path.join(linksDir, 'Hero.png');
  fs.writeFileSync(heroPath, TINY_PNG_HERO);

  const psdPath = path.join(sourceDir, 'Brand_Hero.psd');
  const psdBytes = createGoldenPsdBuffer({
    externalFullPath: `file://${heroPath}`,
    externalFileName: 'Hero.png',
    embeddedName: 'embedded-badge.png',
    embeddedBytes: TINY_PNG_EMBEDDED,
  });
  fs.writeFileSync(psdPath, psdBytes);

  return {
    rootDir,
    sourceDir,
    linksDir,
    packageOutDir,
    userDataDir,
    psdPath,
    heroPath,
    expectedHashes: {
      psd: sha256Buffer(psdBytes),
      hero: sha256Buffer(TINY_PNG_HERO),
      embedded: sha256Buffer(TINY_PNG_EMBEDDED),
    },
  };
}

function walkRegularFiles(dirPath, rootDir = dirPath, acc = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in package output: ${path.relative(rootDir, fullPath)}`);
    }
    if (entry.isDirectory()) {
      walkRegularFiles(fullPath, rootDir, acc);
    } else if (entry.isFile()) {
      acc.push({
        relPath: path.relative(rootDir, fullPath).split(path.sep).join('/'),
        fullPath,
      });
    }
  }
  return acc;
}

function verifyTier1PackageOutput(packageFolderPath, fixture) {
  if (!packageFolderPath || !fs.existsSync(packageFolderPath)) {
    throw new Error(`Package folder does not exist: ${packageFolderPath}`);
  }
  const files = walkRegularFiles(packageFolderPath);
  const relPaths = files.map(file => file.relPath).sort();

  const rootProvenance = path.join(packageFolderPath, 'crate-provenance.json');
  if (fs.existsSync(rootProvenance)) {
    throw new Error('Forbidden package-root crate-provenance.json was written.');
  }

  const psdMatch = files.find(file => path.basename(file.relPath) === 'Brand_Hero.psd');
  if (!psdMatch) {
    throw new Error(`Missing packaged Brand_Hero.psd in [${relPaths.join(', ')}]`);
  }
  if (sha256File(psdMatch.fullPath) !== fixture.expectedHashes.psd) {
    throw new Error('Packaged Brand_Hero.psd bytes drifted from source.');
  }

  const heroMatch = files.find(file => path.basename(file.relPath) === 'Hero.png');
  if (!heroMatch) {
    throw new Error(`Missing packaged linked Hero.png in [${relPaths.join(', ')}]`);
  }
  if (sha256File(heroMatch.fullPath) !== fixture.expectedHashes.hero) {
    throw new Error('Packaged Hero.png bytes drifted from source.');
  }

  const embeddedMatch = files.find(file => path.basename(file.relPath).includes('embedded-badge'));
  if (!embeddedMatch) {
    throw new Error(`Missing extracted embedded-badge asset in [${relPaths.join(', ')}]`);
  }
  if (sha256File(embeddedMatch.fullPath) !== fixture.expectedHashes.embedded) {
    throw new Error('Extracted embedded-badge.png bytes drifted from embedded source.');
  }

  const diagPath = path.join(packageFolderPath, 'Crate Diagnostics', 'crate-provenance.json');
  if (!fs.existsSync(diagPath)) {
    throw new Error(`Missing Crate Diagnostics/crate-provenance.json in [${relPaths.join(', ')}]`);
  }
  const diagText = fs.readFileSync(diagPath, 'utf8');
  const username = os.userInfo().username;
  if (username && diagText.includes(`/Users/${username}`)) {
    throw new Error('Diagnostic report leaked local /Users/<username> path.');
  }
  const diagJson = JSON.parse(diagText);

  const junk = relPaths.filter(rel => {
    const base = path.basename(rel);
    return base === '.DS_Store' || base.startsWith('._');
  });
  if (junk.length > 0) {
    throw new Error(`Unexpected macOS junk files in package output: ${junk.join(', ')}`);
  }

  return {
    fileCount: files.length,
    relPaths,
    diagnosticsNodeCount: Array.isArray(diagJson.nodes) ? diagJson.nodes.length : 0,
    diagnosticsEdgeCount: Array.isArray(diagJson.edges) ? diagJson.edges.length : 0,
  };
}

function cleanupTier1Fixture(fixture) {
  if (fixture && fixture.rootDir && fs.existsSync(fixture.rootDir)) {
    fs.rmSync(fixture.rootDir, { recursive: true, force: true });
  }
}

module.exports = {
  TINY_PNG_HERO,
  TINY_PNG_EMBEDDED,
  createGoldenPsdBuffer,
  createTier1Fixture,
  verifyTier1PackageOutput,
  cleanupTier1Fixture,
};
