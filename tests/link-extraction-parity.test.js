'use strict';

// Cross-entry-point parity between watching link extraction (main.js) and
// Quick Package (parsers/). Watching functions are the unmodified main.js
// bodies evaluated in a VM context, as tests/fixtures/linked-asset-main.cjs
// does; Quick Package uses the real parser classes. Every fixture is
// synthetic, and every archive is built with the system zip tool.

const assert = require('./bounded-assert');
// Must run before parsers/native-helper loads: provides the Swift helper binary on macOS CI.
require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { createRequire } = require('node:module');
const test = require('node:test');
const { mainExtractor } = require('./fixtures/linked-asset-main.cjs');
const { AIParser } = require('../parsers/ai');
const { InDesignParser } = require('../parsers/indesign');
const { PowerPointParser } = require('../parsers/powerpoint');
const { PSDParser } = require('../parsers/psd');
const { parsePsd, sendPsdRecords } = require('../parsers/add-files-psd-worker');

const root = path.resolve(__dirname, '..');
const mainFile = path.join(root, 'main.js');
const mainSource = fs.readFileSync(mainFile, 'utf8');
const S = '/Users/crate-synthetic-link-parity';

function topLevelFunction(name) {
  const marker = new RegExp(`^(?:async )?function ${name}\\(`, 'm');
  const found = marker.exec(mainSource);
  assert.ok(found, `main.js has no top-level ${name}`);
  const end = mainSource.indexOf('\n}\n', found.index);
  assert.ok(end > found.index);
  return mainSource.slice(found.index, end + 2);
}

function parserImports() {
  // The real top-level parser imports the evaluated bodies depend on.
  return mainSource.split('\n').filter(line =>
    /^const \{[^}]*\} = require\('\.\/parsers\/(?:linked-asset-matcher|xml-path|ooxml-links)'\);$/.test(line));
}

function loadMain(names, extra = {}) {
  const context = vm.createContext({
    fs, path, Buffer, setImmediate, console: { warn() {}, error() {}, log() {} },
    require: createRequire(mainFile), execFileAsync: promisify(execFile),
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024,
    runAddFilesRegexWorker: () => { throw new Error('unexpected-worker-call'); },
    ...extra,
  });
  vm.runInContext([...parserImports(), ...names.map(topLevelFunction)].join('\n'), context, { filename: mainFile });
  return context;
}

const watching = loadMain(['extractLinkedAssetsIdml', 'extractLinkedAssetsZipMedia', 'extractPsdAssets', 'isAddFilesSourceIdentityCurrent'], {
  extractLinkedAssetsRegex: async () => { throw new Error('unexpected-raw-zip-fallback'); },
});
const watchingRegex = mainExtractor(root);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-link-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let archiveCount = 0;
function zipArchive(dir, ext, entries, { store = false } = {}) {
  const staging = path.join(dir, `staging-${++archiveCount}`);
  for (const [entry, contents] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(staging, entry)), { recursive: true });
    fs.writeFileSync(path.join(staging, entry), contents);
  }
  const file = path.join(dir, `Fixture-${archiveCount}${ext}`);
  const result = spawnSync('/usr/bin/zip', ['-q', '-X', ...(store ? ['-0'] : []), '-r', file, '.'], { cwd: staging });
  assert.equal(result.status, 0, String(result.stderr));
  return file;
}

function link(uri) { return `<Link Self="u1" LinkResourceURI="${uri}" StoredState="Normal"/>`; }
function spread(...body) {
  return `<?xml version="1.0" encoding="UTF-8"?><idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">${body.join('')}</idPkg:Spread>`;
}

async function runWatchingIdml(file, options) {
  const notes = [];
  const paths = await watching.extractLinkedAssetsIdml(file, { ...options, onUnresolvedDependency: reason => notes.push(reason) });
  return { paths: Array.from(paths), notes };
}

async function quick(ParserClass, file) {
  return Array.from(await new ParserClass().extractAssets(file), asset => ({ path: asset.path, exists: asset.exists }));
}

const sorted = values => [...new Set(values)].sort();
const MODES = { ordinary: {}, strict: { strict: true }, verify: { strict: true, ordinaryVerification: true } };

// IDML rows both stacks must agree on. `paths` is the declared-link set inside
// both stacks' policy; `notes` lists watching's unresolved notes in every mode.
const IDML_PARITY = [
  { id: 'single-slash', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/x.png`)) }, paths: [`${S}/x.png`] },
  { id: 'triple-slash', entries: { 'Spreads/Spread_1.xml': spread(link(`file://${S}/x.png`)) }, paths: [`${S}/x.png`] },
  { id: 'localhost', entries: { 'Spreads/Spread_1.xml': spread(link(`file://localhost${S}/x.png`)) }, paths: [`${S}/x.png`] },
  { id: 'single-slash-percent-space', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/My%20Folder/x.png`)) }, paths: [`${S}/My Folder/x.png`] },
  { id: 'triple-slash-percent-space', entries: { 'Spreads/Spread_1.xml': spread(link(`file://${S}/My%20Folder/x.png`)) }, paths: [`${S}/My Folder/x.png`] },
  { id: 'xml-entity-ampersand', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/R&amp;D/x.png`)) }, paths: [`${S}/R&D/x.png`] },
  { id: 'percent-ampersand', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/R%26D/x.png`)) }, paths: [`${S}/R&D/x.png`] },
  { id: 'woff2', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/Brand.woff2`)) }, paths: [`${S}/Brand.woff2`] },
  { id: 'malformed-percent', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/100%.png`)) }, paths: [`${S}/100%.png`] },
  { id: 'non-file-scheme', entries: { 'Spreads/Spread_1.xml': spread(link('https://example.invalid/x.png')) }, paths: [], notes: ['unsupported-declared-link-uri'] },
  { id: 'two-links-one-entry', entries: { 'Spreads/Spread_1.xml': spread(link(`file:${S}/a.png`), link(`file://${S}/b.tif`)) }, paths: [`${S}/a.png`, `${S}/b.tif`] },
  { id: 'same-link-two-entries', entries: {
    'Spreads/Spread_1.xml': spread(link(`file://${S}/a.png`)),
    'Resources/Graphic.xml': spread(link(`file:${S}/a.png`)),
  }, paths: [`${S}/a.png`] },
];

test('IDML declared links: both stacks agree in ordinary, strict and verification modes', async t => {
  const dir = tempDir(t);
  for (const row of IDML_PARITY) {
    const file = zipArchive(dir, '.idml', row.entries);
    const quickAssets = await quick(InDesignParser, file);
    assert.deepEqual(sorted(quickAssets.map(asset => asset.path)), sorted(row.paths), `${row.id}: Quick Package`);
    // Synthetic links do not exist; Quick Package still reports each one, missing.
    assert.ok(quickAssets.every(asset => asset.exists === false), `${row.id}: Quick Package existence`);
    for (const [mode, options] of Object.entries(MODES)) {
      const result = await runWatchingIdml(file, options);
      assert.deepEqual(sorted(result.paths), sorted(row.paths), `${row.id}: watching ${mode}`);
      assert.equal(result.paths.length, new Set(result.paths).size, `${row.id}: watching ${mode} de-duplicates`);
      assert.deepEqual(result.notes, row.notes || [], `${row.id}: watching ${mode} notes`);
    }
  }
});

test('IDML: a declared link to a missing file is still returned by watching strict mode and reported missing by Quick Package', async t => {
  const dir = tempDir(t);
  const besideCheckout = fs.mkdtempSync(path.join(path.dirname(root), 'crate-link-parity-present-'));
  t.after(() => fs.rmSync(besideCheckout, { recursive: true, force: true }));
  const present = path.join(besideCheckout, 'Present Image.png');
  const missing = path.join(besideCheckout, 'Missing Image.png');
  fs.writeFileSync(present, 'synthetic present asset');
  if (!/^\/(?:Users|Volumes)\//.test(present)) {
    t.skip('checkout is outside /Users or /Volumes, so watching policy would not admit this path');
    return;
  }
  const file = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread(
    link(`file://${encodeURI(present)}`), link(`file:${encodeURI(missing)}`)) });
  assert.deepEqual(await quick(InDesignParser, file), [{ path: present, exists: true }, { path: missing, exists: false }]);
  for (const options of Object.values(MODES)) {
    assert.deepEqual(await runWatchingIdml(file, options), { paths: [present, missing], notes: [] });
  }
});

test('IDML: an accepted link outside /Users and /Volumes keeps the unresolved note and verification-only admission', async t => {
  const dir = tempDir(t);
  for (const uri of ['file:/opt/crate-synthetic/x.png', 'file:///opt/crate-synthetic/x.png', 'file://localhost/opt/crate-synthetic/x.png']) {
    const file = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread(link(uri)) });
    assert.deepEqual(await runWatchingIdml(file, MODES.ordinary), { paths: [], notes: ['unsupported-declared-link-uri'] }, uri);
    assert.deepEqual(await runWatchingIdml(file, MODES.strict), { paths: [], notes: ['unsupported-declared-link-uri'] }, uri);
    assert.deepEqual(await runWatchingIdml(file, MODES.verify), { paths: ['/opt/crate-synthetic/x.png'], notes: ['unsupported-declared-link-uri'] }, uri);
  }
});

function writeAi(file, text) { fs.writeFileSync(file, `%PDF-1.7\n${text}\n%%EOF\n`); }
function writeRaw(file, text) { fs.writeFileSync(file, `synthetic saved bytes\n${text}\n`); }
function writePptx(dir, target) {
  return zipArchive(dir, '.pptx', {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${target}" TargetMode="External"/></Relationships>`,
  });
}
function writeKey(dir, text) {
  // Stored, not deflated, so the reference is visible in the archive bytes.
  return zipArchive(dir, '.key', { 'Index/Metadata.iwa': `synthetic keynote metadata ${text} end` }, { store: true });
}
function writePsd(file, fullPath) {
  const { writePsdBuffer } = require('ag-psd');
  fs.writeFileSync(file, writePsdBuffer({ width: 1, height: 1, linkedFiles: [{
    id: '11111111-1111-4111-8111-111111111111', name: path.basename(fullPath), childDocumentID: '',
    linkedFile: { fileSize: 1, name: path.basename(fullPath), fullPath, originalPath: fullPath, relativePath: path.basename(fullPath) },
  }] }));
}

// Watching's Add Files PSD route: the production worker's linked-path records
// become the validated worker result that main's extractPsdAssets consumes.
async function watchingPsd(file) {
  const parsed = parsePsd(file);
  const entries = [];
  let current = null;
  await sendPsdRecords(parsed, async record => {
    if (record.type === 'record') current = record.kind === 'linked-path' ? '' : null;
    else if (record.type === 'text' && current !== null) current += record.text;
    else if (record.type === 'record-end' && current !== null) { entries.push({ filePath: current, source: 'psd-linked' }); current = null; }
  });
  const workerResult = { sourceIdentity: parsed.sourceIdentity, entries, transaction: { promote: () => [] } };
  return Array.from(await watching.extractPsdAssets(file, 'synthetic-project', () => true, { validatedPsdResult: workerResult }),
    entry => entry.filePath);
}

const WATCHING = {
  '.ai': file => watchingRegex(file, { strict: true }),
  '.indd': file => watchingRegex(file, { strict: true }), // saved-bytes route when InDesign is not queried
  '.ppt': file => watchingRegex(file, { strict: true }),
  '.pptx': file => watching.extractLinkedAssetsZipMedia(file, { strict: true }),
  '.key': file => watching.extractLinkedAssetsZipMedia(file, { strict: true }),
  '.psd': watchingPsd,
  '.idml': async file => (await runWatchingIdml(file, MODES.ordinary)).paths,
};
const QUICK = { '.ai': AIParser, '.indd': InDesignParser, '.ppt': PowerPointParser, '.pptx': PowerPointParser, '.key': PowerPointParser, '.psd': PSDParser, '.idml': InDesignParser };

function build(dir, ext, input) {
  if (ext === '.pptx') return writePptx(dir, input);
  if (ext === '.key') return writeKey(dir, input);
  if (ext === '.idml') return zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': input });
  const file = path.join(dir, `Source-${++archiveCount}${ext}`);
  if (ext === '.ai') writeAi(file, input);
  else if (ext === '.psd') writePsd(file, input);
  else writeRaw(file, input);
  return file;
}

async function both(dir, ext, input) {
  const file = build(dir, ext, input);
  const watchingPaths = Array.from(await WATCHING[ext](file));
  const quickPaths = (await quick(QUICK[ext], file)).map(asset => asset.path);
  return { watchingPaths, quickPaths };
}

test('other shared formats agree on a simple single link inside both stacks\' policy', async t => {
  const dir = tempDir(t);
  const besideCheckout = fs.mkdtempSync(path.join(path.dirname(root), 'crate-link-parity-psd-'));
  t.after(() => fs.rmSync(besideCheckout, { recursive: true, force: true }));
  const presentPsdLink = path.join(besideCheckout, 'Linked.png');
  fs.writeFileSync(presentPsdLink, 'synthetic linked asset');
  const rows = [
    ['.ai', `${S}/linked.png`, [`${S}/linked.png`]],
    ['.ai', `${S}/a.png ${S}/b.png`, [`${S}/a.png`, `${S}/b.png`]],
    ['.ai', '/Volumes/crate-synthetic/linked.png', ['/Volumes/crate-synthetic/linked.png']],
    ['.indd', `${S}/linked.tif`, [`${S}/linked.tif`]],
    ['.pptx', `file://${S}/linked.png`, [`${S}/linked.png`]],
    ['.psd', presentPsdLink, [presentPsdLink]],
  ];
  for (const [ext, input, expected] of rows) {
    const { watchingPaths, quickPaths } = await both(dir, ext, input);
    assert.deepEqual(watchingPaths, expected, `${ext}: watching`);
    assert.deepEqual(quickPaths, expected, `${ext}: Quick Package`);
  }
});

// Differences this PR deliberately leaves in place. Each row pins both stacks'
// current output so a change to either one fails here and must be reviewed.
const KNOWN_DIFFERENCES = [
  { id: 'ai-font-extension', ext: '.ai', input: `${S}/Brand.woff2`,
    watching: [`${S}/Brand.woff2`], quick: [],
    reason: 'different extension lists: Quick Package AI does not copy web-font extensions (.woff2/.woff)' },
  { id: 'ai-psb-extension', ext: '.ai', input: `${S}/Smart.psb`,
    watching: [], quick: [`${S}/Smart.psb`],
    reason: 'different extension lists: only Quick Package AI lists .psb' },
  { id: 'indd-greedy-vs-lazy', ext: '.indd', input: `${S}/a.png ${S}/b.png`,
    watching: [`${S}/a.png`, `${S}/b.png`], quick: [`${S}/a.png ${S}/b.png`],
    reason: 'greedy versus lazy matching in the binary InDesign scan' },
  { id: 'indd-volumes-root', ext: '.indd', input: '/Volumes/crate-synthetic/linked.png',
    watching: ['/Volumes/crate-synthetic/linked.png'], quick: [],
    reason: 'different roots: Quick Package INDD matches /Users/ only' },
  { id: 'ppt-quick-no-scan', ext: '.ppt', input: `${S}/linked.png`,
    watching: [`${S}/linked.png`], quick: [],
    reason: 'Quick Package returns no links for .ppt; watching scans its bytes' },
  { id: 'key-raw-pass', ext: '.key', input: `${S}/linked.png`,
    watching: [`${S}/linked.png`], quick: [],
    reason: 'extra raw pass: watching scans Keynote archive bytes; Quick Package reads embedded media only' },
  { id: 'psd-missing-linked-file', ext: '.psd', input: `${S}/Missing.png`,
    watching: [], quick: [`${S}/Missing.png`],
    reason: 'watching keeps a PSD linked path only if it exists; Quick Package reports it with exists: false' },
  { id: 'idml-raw-path-outside-attribute', ext: '.idml', input: spread(`<Content>${S}/raw.png</Content>`),
    watching: [`${S}/raw.png`], quick: [],
    reason: 'extra raw pass: watching also scans IDML XML text; Quick Package reads LinkResourceURI only' },
  { id: 'idml-raw-entity-path-outside-attribute', ext: '.idml', input: spread(`<Content>${S}/R&amp;D/raw.png</Content>`),
    watching: [`${S}/R&D/raw.png`], quick: [],
    reason: 'extra raw pass (entity-decoded): Quick Package reads LinkResourceURI only' },
  { id: 'idml-outside-roots', ext: '.idml', input: spread(link('file:///opt/crate-synthetic/x.png')),
    watching: [], quick: ['/opt/crate-synthetic/x.png'],
    reason: 'different roots: watching admits /Users/ and /Volumes/ (outside paths only under verification); Quick Package excludes only system prefixes' },
  { id: 'idml-other-host', ext: '.idml', input: spread(link(`file://server${S}/x.png`)),
    watching: [`${S}/x.png`], quick: [],
    reason: 'extra raw pass: both reject the host; watching\'s raw pass still reads the path text inside the rejected attribute' },
  { id: 'idml-extra-slashes', ext: '.idml', input: spread(link(`file:///${S}/x.png`)),
    watching: [`${S}/x.png`], quick: [`/${S}/x.png`],
    reason: 'neither accepts file://// as a declared link; Quick Package keeps its prior reading (two leading slashes), watching\'s raw pass reads the path text' },
];

test('KNOWN_DIFFERENCES: each listed difference still produces exactly its recorded outputs', async t => {
  const dir = tempDir(t);
  const ids = new Set();
  for (const row of KNOWN_DIFFERENCES) {
    assert.ok(!ids.has(row.id), row.id); ids.add(row.id);
    assert.ok(row.reason && row.reason.length > 10, row.id);
    const { watchingPaths, quickPaths } = await both(dir, row.ext, row.input);
    assert.deepEqual(watchingPaths, row.watching, `${row.id}: watching`);
    assert.deepEqual(quickPaths, row.quick, `${row.id}: Quick Package`);
    assert.notDeepEqual(sorted(row.watching), sorted(row.quick), `${row.id} is no longer a difference; remove it from the table`);
  }
});

test('IDML raw pass: matches inside an accepted declared link are dropped, others stay', async t => {
  const dir = tempDir(t);
  // A rejected attribute keeps its raw match exactly (undecoded), as before.
  const rejected = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread(link(`file://server${S}/R&amp;D/x.png`)) });
  assert.deepEqual(await runWatchingIdml(rejected, MODES.ordinary),
    { paths: [`${S}/R&amp;D/x.png`], notes: ['unsupported-declared-link-uri'] });
  // An accepted link plus a raw path elsewhere: attribute result first, then raw.
  const mixed = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread(
    `<Content>${S}/raw.png</Content>`, link(`file:${S}/My%20Folder/Brand.woff2`), `<Content>${S}/My%20Folder/Brand.woff2</Content>`) });
  assert.deepEqual(await runWatchingIdml(mixed, MODES.ordinary),
    { paths: [`${S}/My Folder/Brand.woff2`, `${S}/raw.png`, `${S}/My%20Folder/Brand.woff2`], notes: [] });
  // An accepted link outside the roots does not suppress raw matches inside it.
  const outside = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread(link(`file:///opt${S}/x.png`)) });
  assert.deepEqual(await runWatchingIdml(outside, MODES.ordinary), { paths: [`${S}/x.png`], notes: ['unsupported-declared-link-uri'] });
  assert.deepEqual(await runWatchingIdml(outside, MODES.verify), { paths: [`/opt${S}/x.png`, `${S}/x.png`], notes: ['unsupported-declared-link-uri'] });
});

test('IDML raw pass: entity decoding is skipped for an entry that contains a CDATA section', async t => {
  const dir = tempDir(t);
  // Inside CDATA, &amp; is literal text, so the raw match is kept exactly as before.
  const cdata = zipArchive(dir, '.idml', {
    'Stories/Story_1.xml': spread(`<Content><![CDATA[${S}/R&amp;D/raw.png]]></Content>`, `<Content>${S}/Other&amp;Co/raw.png</Content>`),
    'Stories/Story_2.xml': spread(`<Content>${S}/Plain&amp;Entry/raw.png</Content>`),
  });
  const result = await runWatchingIdml(cdata, MODES.ordinary);
  // The guard is per entry: Story_1 keeps raw text, Story_2 is still decoded.
  assert.deepEqual(sorted(result.paths), sorted([`${S}/R&amp;D/raw.png`, `${S}/Other&amp;Co/raw.png`, `${S}/Plain&Entry/raw.png`]));
  assert.equal(result.paths.length, 3);
  assert.deepEqual(result.notes, []);
  // A declared link is decoded as an attribute value whether or not the entry has CDATA.
  const declared = zipArchive(dir, '.idml', { 'Spreads/Spread_1.xml': spread('<Note><![CDATA[x]]></Note>', link(`file:${S}/R&amp;D/x.png`)) });
  assert.deepEqual(await runWatchingIdml(declared, MODES.strict), { paths: [`${S}/R&D/x.png`], notes: [] });
});

test('Quick Package IDML checks existence at most once per distinct path while admitting every link', async t => {
  const dir = tempDir(t);
  const repeated = `file://${S}/repeated.png`;
  const file = zipArchive(dir, '.idml', {
    'Spreads/Spread_1.xml': spread(...Array.from({ length: 5 }, () => link(repeated)), link(`file:${S}/other.png`)),
    'Spreads/Spread_2.xml': spread(...Array.from({ length: 5 }, () => link(repeated))),
  });
  const parser = new InDesignParser();
  const checked = [];
  let appended = 0;
  const fileExists = parser.fileExists.bind(parser);
  const appendAsset = parser.appendAsset.bind(parser);
  parser.fileExists = candidate => { checked.push(candidate); return fileExists(candidate); };
  parser.appendAsset = (...args) => { appended++; return appendAsset(...args); };
  assert.deepEqual(Array.from(await parser.extractAssets(file), asset => [asset.path, asset.exists]),
    [[`${S}/repeated.png`, false], [`${S}/other.png`, false]]);
  assert.deepEqual(checked, [`${S}/repeated.png`, `${S}/other.png`]);
  assert.equal(appended, 11, 'every link still passes through the admission budget');
  // The memo is per extraction: a second extraction checks again.
  await parser.extractAssets(file);
  assert.equal(checked.length, 4);
});

test('Quick Package Illustrator unified O(N) grammar matches across helper ON and OFF for edge cases, base names, and web-font exclusion', async t => {
  const { nativeHelper } = require('../parsers/native-helper');
  const dir = tempDir(t);
  const longPath = `/Users/synthetic/${'a'.repeat(4100)}/hero.png`;
  const cases = [
    { name: 'psb', input: `${S}/Smart.psb`, expected: [`${S}/Smart.psb`] },
    { name: 'multi', input: `${S}/a.png ${S}/b.png`, expected: [`${S}/a.png`, `${S}/b.png`] },
    { name: 'volumes', input: '/Volumes/crate-synthetic/linked.png', expected: ['/Volumes/crate-synthetic/linked.png'] },
    { name: 'volumes-nested-users', input: '/Volumes/StudioNAS/Users/alice/hero.png', expected: ['/Volumes/StudioNAS/Users/alice/hero.png'] },
    { name: 'woff2-excluded', input: `${S}/Brand.woff2`, expected: [] },
    { name: 'woff2-then-volumes', input: `${S}/Brand.woff2 /Volumes/Studio/hero.png`, expected: ['/Volumes/Studio/hero.png'] },
    { name: 'dotted-home-ai', input: '/Users/sam.ainsworth/Documents/logo.png', expected: ['/Users/sam.ainsworth/Documents/logo.png'] },
    { name: 'dotted-home-fig', input: '/Users/ana.figueroa/Work/hero.jpg', expected: ['/Users/ana.figueroa/Work/hero.jpg'] },
    { name: 'mid-path-ai-folder', input: '/Users/me/Client.ai files/hero.png', expected: ['/Users/me/Client.ai files/hero.png'] },
    { name: 'double-ext', input: '/Users/me/shot.psd.png', expected: ['/Users/me/shot.psd.png'] },
    { name: 'mid-path-mp4', input: '/Users/me/Movie.mp4 stills/frame.png', expected: ['/Users/me/Movie.mp4 stills/frame.png'] },
    { name: 'mid-path-woff2', input: '/Users/me/Brand.woff2.png', expected: ['/Users/me/Brand.woff2.png'] },
    { name: 'mid-path-ttf', input: '/Users/a/b.ttf and c.png', expected: ['/Users/a/b.ttf and c.png'] },
    { name: 'reject-partial-pngx', input: '/Users/me/a.pngx', expected: [] },
    { name: 'reject-partial-aif', input: '/Users/me/x.aif', expected: [] },
    { name: 'reject-pipe-delimiter', input: '/Users/me/a|b.png', expected: [] },
    { name: 'reject-star-delimiter', input: '/Users/me/a*b.png', expected: [] },
    { name: 'reject-question-delimiter', input: '/Users/me/a?b.png', expected: [] },
    { name: 'reject-over-4096', input: longPath, expected: [] },
    { name: 'xmp-mid-path-ai', input: '<stRef:filePath>/Users/me/Client.ai files/hero.png</stRef:filePath>', expected: ['/Users/me/Client.ai files/hero.png'] },
    { name: 'xmp-link-resource-uri', input: 'LinkResourceURI="file:///Users/me/a%20b.png"', expected: ['/Users/me/a%20b.png', '/Users/me/a b.png'] },
    { name: 'inner-lowercase-users-dir', input: '/Users/me/Projects/users/avatar.png', expected: ['/Users/me/Projects/users/avatar.png'] },
    { name: 'inner-backup-users-dir', input: '/Users/me/Old Mac/Users/jane/logo.png', expected: ['/Users/me/Old Mac/Users/jane/logo.png'] },
    { name: 'inner-home-backup-users-dir', input: '/Users/me/Backup/Users/me/Documents/logo.png', expected: ['/Users/me/Backup/Users/me/Documents/logo.png'] },
    { name: 'inner-volumes-dir', input: '/Users/me/Client/Volumes/hero.png', expected: ['/Users/me/Client/Volumes/hero.png'] },
    { name: 'inner-volumes-archive-dir', input: '/Users/me/Volumes/Archive/logo.png', expected: ['/Users/me/Volumes/Archive/logo.png'] },
    { name: 'inner-paren-before-users-dir', input: '/Users/me/Archive (old)/Users/jo/a.png', expected: ['/Users/me/Archive (old)/Users/jo/a.png'] },
    { name: 'adjacent-pdf-strings-paren', input: '(/Users/a/1.png)(/Users/b/2.png)', expected: ['/Users/a/1.png', '/Users/b/2.png'] },
    { name: 'non-utf8-macroman-byte', input: Buffer.concat([Buffer.from('/Users/me/caf'), Buffer.from([0x8e]), Buffer.from('.png')]), expected: ['/Users/me/caf\uFFFD.png'] },
  ];
  const prevDisable = process.env.CRATE_DISABLE_NATIVE_HELPER;
  t.after(() => {
    if (prevDisable === undefined) delete process.env.CRATE_DISABLE_NATIVE_HELPER;
    else process.env.CRATE_DISABLE_NATIVE_HELPER = prevDisable;
  });

  // Always exercise helper OFF (forced JS fallback)
  process.env.CRATE_DISABLE_NATIVE_HELPER = '1';
  const offByCase = new Map();
  for (const tc of cases) {
    const file = Buffer.isBuffer(tc.input)
      ? (() => {
          const p = path.join(dir, `${tc.name}.ai`);
          fs.writeFileSync(p, Buffer.concat([Buffer.from('%PDF-1.5\n'), tc.input, Buffer.from('\n%%EOF\n')]));
          return p;
        })()
      : build(dir, '.ai', tc.input);
    const offPaths = (await quick(AIParser, file)).map(a => a.path);
    assert.deepEqual(offPaths, tc.expected, `${tc.name} (helper OFF)`);
    offByCase.set(tc.name, offPaths);
  }

  // Exercise helper ON in an explicit subtest so helper-OFF runs report a visible skip
  if (prevDisable === undefined) delete process.env.CRATE_DISABLE_NATIVE_HELPER;
  else process.env.CRATE_DISABLE_NATIVE_HELPER = prevDisable;
  await t.test('helper ON matches helper OFF', { skip: !nativeHelper.isAvailable() }, async () => {
    for (const tc of cases) {
      const file = Buffer.isBuffer(tc.input)
        ? path.join(dir, `${tc.name}.ai`)
        : build(dir, '.ai', tc.input);
      const onPaths = (await quick(AIParser, file)).map(a => a.path);
      assert.deepEqual(onPaths, tc.expected, `${tc.name} (helper ON)`);
      assert.deepEqual(onPaths, offByCase.get(tc.name), `${tc.name} (ON == OFF parity)`);
    }
  });
});

test('Quick Package Illustrator fallback stays strictly linear O(N) on pathological repeated /Users/ runs', async t => {
  const dir = tempDir(t);
  const prevDisable = process.env.CRATE_DISABLE_NATIVE_HELPER;
  process.env.CRATE_DISABLE_NATIVE_HELPER = '1';
  t.after(() => {
    if (prevDisable === undefined) delete process.env.CRATE_DISABLE_NATIVE_HELPER;
    else process.env.CRATE_DISABLE_NATIVE_HELPER = prevDisable;
  });
  // 256 KB delimiter-free run of repeated /Users/ (took >2,200 ms with quadratic rescanning)
  const pathological = '/Users/'.repeat(36500);
  const file = build(dir, '.ai', pathological);
  const startedAt = Date.now();
  const assets = await quick(AIParser, file);
  const elapsedMs = Date.now() - startedAt;
  assert.deepEqual(assets, []);
  assert.ok(elapsedMs < 500, `expected linear O(N) scan under 500ms, got ${elapsedMs}ms`);
});
