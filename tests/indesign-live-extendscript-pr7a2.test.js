'use strict';

// PR 7A-2: live InDesign ExtendScript reader, selective IDML reading, one
// InDesign snapshot per pre-package scan, and concurrent live-app polling.
// Production bodies from main.js run in VM contexts over synthetic objects.
// No Adobe application, osascript, zip tool or real home folder is used.
const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { fileURLToPath } = require('node:url');
const { decodeXMLPath, fileUriToPath } = require('../parsers/xml-path');
const { ADMISSION_LIMITS, admissionError, isParserAdmissionError } = require('../parsers/admission-budgets');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

function topLevelFunction(name) {
  const found = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(main);
  assert.ok(found, `main.js has no top-level ${name}`);
  const end = main.indexOf('\n}\n', found.index);
  assert.ok(end > found.index, name);
  return main.slice(found.index, end + 2);
}
function constant(name) {
  const start = main.indexOf(`\nconst ${name} = `);
  assert.ok(start >= 0, `main.js has no ${name}`);
  const end = main.indexOf('`;\n', start);
  assert.ok(end > start, name);
  return main.slice(start + 1, end + 3);
}
function load(bindings, constants, functions) {
  const context = vm.createContext({ path, Buffer, console: { log: noop, warn: noop, error: noop }, ...bindings });
  vm.runInContext([...constants.map(constant), ...functions.map(topLevelFunction)].join('\n'), context);
  return context;
}

// Synthetic path identity: no realpath, so nothing touches the disk.
const normalizeTrackedFilePath = value =>
  typeof value === 'string' && value.trim() ? path.resolve(value.trim()).replace(/\/+$/, '').toLowerCase() : '';
const PARSERS = ['parseInDesignActiveSessionOutput', 'parseDependableInDesignBaselineSnapshot',
  'normalizeIllustratorEvidencePath', 'normalizeIllustratorHfsPath', 'recordIllustratorPathNormalization',
  'sanitizeLiveEvidenceText', 'incrementLiveAppSkipCount', 'normalizeLiveCaptureReason'];
const live = load({ fileURLToPath, normalizeTrackedFilePath }, ['INDD_APPLESCRIPT', 'INDD_ACTIVE_SESSION_JAVASCRIPT'],
  ['buildInDesignActiveSessionScripts', ...PARSERS]);
const INDD_APPLESCRIPT = vm.runInContext('INDD_APPLESCRIPT', live);
const JSX = vm.runInContext('INDD_ACTIVE_SESSION_JAVASCRIPT', live);
const GUARD = 'if application "Adobe InDesign" is running then';
const INCOMPLETE = /asset_baseline_indesign_snapshot_incomplete/;
const strict = output => live.parseDependableInDesignBaselineSnapshot(output, null, { allowMissingSelectedSource: true });

// --- 1. Script structure ---------------------------------------------------

test('the AppleScript fallback is unchanged and every entry starts with the running guard', () => {
  assert.equal(crypto.createHash('sha256').update(INDD_APPLESCRIPT).digest('hex'),
    '6ebfe00cc75601fd2ca375f9850cad66cf1536489e75746fcee18e9a03f6f8e8', 'INDD_APPLESCRIPT is byte-identical to v2.4.x');
  const resolveScriptPath = name => '/private/synthetic "quoted" \\ dir/' + name;
  for (const entryName of ['crate-indd-poll.applescript', 'crate-indd-query.applescript', 'crate-indd-scan.applescript']) {
    const scripts = live.buildInDesignActiveSessionScripts({ resolveScriptPath }, entryName);
    assert.deepEqual(Object.keys(scripts), ['crate-indd-active-session.jsx', entryName]);
    assert.equal(scripts['crate-indd-active-session.jsx'], JSX);
    const entry = scripts[entryName];
    assert.ok(entry.startsWith(GUARD + '\n'), entryName);
    assert.ok(entry.trim().endsWith('end if'), entryName);
    // The primary read is the guarded prefix; the fallback is INDD_APPLESCRIPT verbatim.
    assert.ok(entry.endsWith('\n' + INDD_APPLESCRIPT));
    const primary = entry.slice(0, entry.length - INDD_APPLESCRIPT.length);
    assert.equal(primary.match(/do script/g).length, 1);
    assert.equal(entry.match(/do script/g).length, 1, 'the fallback sends no script');
    assert.ok(primary.includes('read (POSIX file ' + JSON.stringify(resolveScriptPath('crate-indd-active-session.jsx')) + ') as «class utf8»'));
    assert.match(primary, /try\s+set sessionScript[\s\S]*with timeout of 5 seconds\s+tell application "Adobe InDesign"\s+set sessionRows to \(do script sessionScript language javascript\) as text\s+end tell\s+end timeout/);
    assert.match(primary, /if sessionRows starts with \("END" & tab\) or sessionRows contains \(linefeed & "END" & tab\) then return sessionRows\s+end try\s+end if\s+$/);
  }
});

test('the session JSX is static ES3 and never reads the saved flag', () => {
  assert.doesNotMatch(JSX, /\b(?:let|const|class)\s|=>|`|\$\{/);
  assert.doesNotMatch(JSX, /\.saved\b/);
  assert.match(JSX, /typeof modified !== 'boolean'/);
  assert.match(JSX, /if \(linkCount > 0\) \{\s+\/\/ everyItem\(\) throws on an empty collection\.\s+var filePaths = links\.everyItem\(\)\.filePath/);
  assert.match(JSX, /File\(raw\)\.fsName/);
});

test('every InDesign call site builds the session scripts behind a typeof guard', () => {
  for (const [entryName, fallback] of [['crate-indd-poll.applescript', 'INDD_APPLESCRIPT'],
    ['crate-indd-query.applescript', 'INDD_APPLESCRIPT'], ['crate-indd-scan.applescript', 'inddAppleScript']]) {
    const guarded = new RegExp(`typeof buildInDesignActiveSessionScripts === 'function'\\s+\\? buildInDesignActiveSessionScripts\\(\\w+, '${entryName.replace(/\./g, '\\.')}'\\)\\s+: \\{ '${entryName.replace(/\./g, '\\.')}': ${fallback} \\}`);
    assert.match(main, guarded, entryName);
  }
  assert.doesNotMatch(main, /\(\) => \(\{ 'crate-indd-(?:poll|query|scan)\.applescript'/, 'no unguarded InDesign script remains');
});

// --- 2 and 3. Saved-document guard and links in the JSX --------------------

const LinkStatus = { NORMAL: 'normal', LINK_MISSING: 'missing', LINK_EMBEDDED: 'embedded' };
// ExtendScript File(): HFS to POSIX without reading the disk. Odd input
// becomes a relative-looking name, as File() can do with unknown text.
function SyntheticFile(raw) {
  if (raw.startsWith('Macintosh HD:')) return { fsName: '/' + raw.slice('Macintosh HD:'.length).split(':').join('/') };
  if (/^[A-Za-z ]+:/.test(raw)) return { fsName: '/Volumes/' + raw.split(':').join('/') };
  return { fsName: '/Applications/Synthetic InDesign/' + raw };
}
function linkItems(items, vmList) {
  return {
    get length() { return items.length; },
    everyItem() {
      if (!items.length) throw new Error('empty collection');
      return { filePath: vmList(items.map(item => item.filePath)), status: vmList(items.map(item => item.status || LinkStatus.NORMAL)) };
    },
  };
}
function savedDocument(name, { id, parent = '/Users/synthetic/Layouts', modified = false, links = [] } = {}) {
  return { name, id, modified, links, filePath: { fsName: parent }, fullName: { fsName: parent + '/' + name, exists: true } };
}
// Runs the JSX over the documents; the first one is active unless given.
function runSession(documents, { active = documents[0] } = {}) {
  const context = vm.createContext({ File: SyntheticFile, LinkStatus });
  const vmList = vm.runInContext('(function (items) { var out = []; for (var i = 0; i < items.length; i++) out.push(items[i]); return out; })', context);
  for (const doc of documents) {
    if (Array.isArray(doc.links)) doc.links = linkItems(doc.links, vmList);
  }
  context.app = { documents, get activeDocument() { if (!active) throw new Error('no active document'); return active; } };
  return vm.runInContext(JSX, context, { timeout: 1000 });
}

test('clean and dirty saved documents keep their paths, flags and links; missing files still convert', () => {
  const clean = savedDocument('Clean.indd', { id: 7, links: [
    { filePath: 'Macintosh HD:Users:synthetic:Links:hero.png' },
    { filePath: 'Macintosh HD:Users:synthetic:Links:never-created.tif', status: LinkStatus.LINK_MISSING },
  ] });
  const dirty = savedDocument('Dirty.indd', { id: 9, modified: true, parent: '/Volumes/Studio/Jobs',
    links: [{ filePath: 'Studio:Jobs:Links:logo.ai' }] });
  const output = runSession([clean, dirty]);
  assert.deepEqual(output.split('\n'), [
    'DOC\t/Users/synthetic/Layouts/Clean.indd\tClean.indd\tfalse\ttrue\t2',
    'LINK\t/Users/synthetic/Layouts/Clean.indd\tClean.indd\t/Users/synthetic/Links/hero.png\tfalse\ttrue',
    'LINK\t/Users/synthetic/Layouts/Clean.indd\tClean.indd\t/Users/synthetic/Links/never-created.tif\tfalse\ttrue',
    'DOC\t/Volumes/Studio/Jobs/Dirty.indd\tDirty.indd\ttrue\tfalse\t1',
    'LINK\t/Volumes/Studio/Jobs/Dirty.indd\tDirty.indd\t/Volumes/Studio/Jobs/Links/logo.ai\ttrue\tfalse',
    'END\t2\t3\t3\t0',
  ]);
  const state = strict(output);
  assert.deepEqual(Array.from(state.documents, doc => [doc.documentPath, doc.modified, doc.current]), [
    ['/Users/synthetic/Layouts/Clean.indd', false, true],
    ['/Volumes/Studio/Jobs/Dirty.indd', true, false],
  ]);
  assert.equal(state.links.length, 3);
});

test('an empty session and a document without links never call everyItem()', () => {
  assert.equal(runSession([], { active: null }), 'END\t0\t0\t0\t0');
  const output = runSession([savedDocument('Empty.indd', { id: 1 })]);
  assert.equal(output, 'DOC\t/Users/synthetic/Layouts/Empty.indd\tEmpty.indd\tfalse\ttrue\t0\nEND\t1\t0\t0\t0');
  assert.equal(strict(output).documents.length, 1);
});

test('a never-saved document that throws stays in the rows and counts, and the baseline fails closed', () => {
  const saved = savedDocument('Saved.indd', { id: 1 });
  const unsaved = { name: 'Untitled-1', id: 2, modified: true, links: [{ filePath: 'Macintosh HD:Users:synthetic:loose.png' }],
    get filePath() { throw new Error('never saved'); }, get fullName() { throw new Error('never saved'); } };
  const output = runSession([saved, unsaved]);
  const rows = output.split('\n');
  assert.equal(rows[1], 'DOC\t\tUntitled-1\ttrue\tfalse\t1');
  assert.equal(rows[2], 'LINK\t\tUntitled-1\t/Users/synthetic/loose.png\ttrue\tfalse');
  assert.equal(rows.at(-1), 'END\t2\t1\t1\t1', 'documentCount keeps the unsaved document and queryErrorCount is raised');
  assert.throws(() => strict(output), INCOMPLETE);
  assert.equal(live.parseInDesignActiveSessionOutput(output).documents[1].documentPath, null);
});

test('non-throwing placeholders and parent-boundary mismatches stay pathless and fail closed', () => {
  for (const [parent, fullName] of [
    [{ fsName: '' }, { fsName: '/Untitled-1', exists: true }],
    [null, { fsName: '/Users/synthetic/Untitled-1', exists: true }],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic/Untitled-1', exists: false }],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic/Untitled-1' }],
    [{ fsName: '/Users/synthetic' }, null],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic-other/Untitled-1', exists: true }],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic/nested/Untitled-1', exists: true }],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic/../Untitled-1', exists: true }],
    [{ fsName: '/Users/synthetic' }, { fsName: '/Users/synthetic/', exists: true }],
    [{ fsName: 'Macintosh HD:Users' }, { fsName: '/Users/Untitled-1', exists: true }],
  ]) {
    const doc = { name: 'Untitled-1', id: 4, modified: false, links: [], filePath: parent, fullName };
    const output = runSession([doc]);
    assert.equal(output, 'DOC\t\tUntitled-1\tfalse\ttrue\t0\nEND\t1\t0\t0\t1', JSON.stringify([parent, fullName]));
    assert.throws(() => strict(output), INCOMPLETE);
  }
});

test('an unknown modified flag, document id or active document discards the attempt for the AppleScript reader', () => {
  for (const modified of [undefined, null, 'false', 0]) {
    const doc = savedDocument('A.indd', { id: 1 });
    doc.modified = modified;
    assert.equal(runSession([doc]), '', String(modified));
  }
  assert.equal(runSession([savedDocument('A.indd', { id: undefined })]), '');
  const doc = savedDocument('A.indd', { id: 1 });
  assert.equal(runSession([doc], { active: null }), '', 'activeDocument throws');
  assert.equal(runSession([doc], { active: { id: 'x' } }), '');
});

test('embedded links without an external file leave every count consistent', () => {
  const doc = savedDocument('Embedded.indd', { id: 3, links: [
    { filePath: '', status: LinkStatus.LINK_EMBEDDED },
    { filePath: null, status: LinkStatus.LINK_EMBEDDED },
    { filePath: 'Macintosh HD:Users:synthetic:Links:kept.png', status: LinkStatus.LINK_EMBEDDED },
    { filePath: 'Macintosh HD:Users:synthetic:Links:placed.png' },
  ] });
  const output = runSession([doc]);
  assert.equal(output.split('\n')[0], 'DOC\t/Users/synthetic/Layouts/Embedded.indd\tEmbedded.indd\tfalse\ttrue\t2');
  assert.equal(output.split('\n').at(-1), 'END\t1\t2\t2\t0');
  assert.deepEqual(Array.from(strict(output).links, link => link.linkedPath),
    ['/Users/synthetic/Links/kept.png', '/Users/synthetic/Links/placed.png']);
});

test('an embedded link with a path that cannot be converted discards the attempt for the AppleScript reader', () => {
  for (const filePath of ['relative-embedded.png', 'Macintosh HD:Users:synthetic:..:embedded.png']) {
    const doc = savedDocument('Embedded.indd', { id: 3, links: [
      { filePath: '', status: LinkStatus.LINK_EMBEDDED },
      { filePath, status: LinkStatus.LINK_EMBEDDED },
      { filePath: 'Macintosh HD:Users:synthetic:Links:placed.png' },
    ] });
    assert.equal(runSession([doc]), '', filePath);
  }
});

test('an unresolvable linked link is counted as a query error, so Retry never accepts a short list', () => {
  const doc = savedDocument('Broken.indd', { id: 3, links: [
    { filePath: '', status: LinkStatus.LINK_MISSING },
    { filePath: 'Macintosh HD:Users:synthetic:Links:placed.png' },
  ] });
  const output = runSession([doc]);
  assert.equal(output.split('\n')[0], 'DOC\t/Users/synthetic/Layouts/Broken.indd\tBroken.indd\tfalse\ttrue\t2');
  assert.equal(output.split('\n').at(-1), 'END\t1\t2\t1\t1');
  assert.throws(() => strict(output), INCOMPLETE);
});

test('doubtful link conversions and changing collections discard the attempt', () => {
  for (const filePath of ['relative.png', 'Macintosh HD:Users:synthetic:a\nDOC\tb.png', 'Macintosh HD:Users:synthetic:..:x.png',
    'Macintosh HD:Users:synthetic:odd/name.png', '/Users/synthetic/../escape.png']) {
    const doc = savedDocument('Doubt.indd', { id: 1, links: [{ filePath }] });
    assert.equal(runSession([doc]), '', JSON.stringify(filePath));
  }
  const doc = savedDocument('Posix.indd', { id: 1, links: [{ filePath: '/Users/synthetic/already-posix.png' }] });
  assert.match(runSession([doc]), /\t\/Users\/synthetic\/already-posix\.png\t/);
  // everyItem() returning a different length than the collection.
  const short = savedDocument('Short.indd', { id: 1, links: [] });
  short.links = { length: 2, everyItem: () => ({ filePath: [], status: [] }) };
  assert.equal(runSession([short]), '');
});

test('control characters in a document name cannot add rows or fields', () => {
  const doc = savedDocument('Safe.indd', { id: 1 });
  doc.name = 'one\ttwo\r\nEND\t9';
  const output = runSession([doc]);
  assert.equal(output.split('\n').length, 2);
  assert.equal(strict(output).documents[0].documentName, 'onetwoEND9');
});

// --- 4. Selective IDML reading -----------------------------------------------

function idmlContext(entries, reads) {
  const archive = { entries, close: async () => {} };
  return load({
    decodeXMLPath, fileUriToPath, ADMISSION_LIMITS, admissionError,
    ZIP_INSPECTION_MESSAGE: 'synthetic admission',
    openInProcessZipArchive: async () => archive,
    readInProcessZipTextEntry: async (_archive, _file, entry) => { reads.push(entry.path); return entry.data; },
    execFileAsync: async () => { throw new Error('unexpected unzip'); },
    extractLinkedAssetsRegex: async () => { throw new Error('unexpected raw-zip fallback'); },
  }, [], ['selectInProcessZipTextEntries', 'extractLinkedAssetsIdml']);
}
const xmlEntry = (entryPath, text, size) => {
  const data = Buffer.from(text);
  return { path: entryPath, size: size ?? data.length, data };
};
async function readIdml(entries, options = {}) {
  const reads = [], notes = [];
  const context = idmlContext(entries, reads);
  const paths = Array.from(await context.extractLinkedAssetsIdml('/synthetic/Layout.idml',
    { ...options, onUnresolvedDependency: note => notes.push(note) }));
  return { paths, notes, reads };
}
const link = (uri, extra = '') => `<Link Self="u1"${extra} LinkResourceURI="${uri}"/>`;
const LINK_FREE = ['Resources/Styles.xml', 'Resources/Graphic.xml', 'Resources/Preferences.xml',
  'Resources/Fonts.xml', 'XML/Tags.xml', 'XML/Mapping.xml'];

test('link-free resources are skipped after they count against the XML budget', async () => {
  const declared = link('file:///Users/synthetic/Links/a.png');
  const entries = [...LINK_FREE.map(name => xmlEntry(name, declared)), xmlEntry('./resources\\fonts.XML', declared),
    xmlEntry('Spreads/Spread_1.xml', declared), xmlEntry('designmap.xml', '<Document/>')];
  const result = await readIdml(entries);
  assert.deepEqual(result.paths, ['/Users/synthetic/Links/a.png']);
  assert.deepEqual(result.reads, ['Spreads/Spread_1.xml', 'designmap.xml'], 'link-free resources are never read');
  // A link-free resource still counts: alone it can exceed the byte budget.
  const oversized = [xmlEntry('Resources/Styles.xml', '<Styles/>', ADMISSION_LIMITS.idmlXmlBytes),
    xmlEntry('Spreads/Spread_1.xml', declared)];
  await assert.rejects(readIdml(oversized, { strict: true }), error => isParserAdmissionError(error));
});

test('entries without a link marker are never UTF-8 decoded; matching stays case-insensitive', async t => {
  const plain = xmlEntry('Stories/Story_1.xml', '<Story><Content>No paths here</Content></Story>');
  const decode = t.mock.method(plain.data, 'toString');
  const lower = xmlEntry('Stories/Story_2.xml', '<Content>/users/synthetic/lower.png</Content>');
  const result = await readIdml([plain, lower]);
  assert.deepEqual(decode.mock.calls.map(call => call.arguments[0]), ['latin1']);
  assert.deepEqual(result.paths, ['/users/synthetic/lower.png'], 'the raw pass still matches /users/ as before');
});

test('embedded links are suppressed in both passes, whatever the attribute order', async () => {
  const xml = [
    link('file:///Users/synthetic/Links/embedded-a.png', ' StoredState="Embedded"'),
    `<Link Self="u2" Name="/Users/synthetic/Links/embedded-b.png" LinkResourceURI="file:/Users/synthetic/Links/embedded-b.png" StoredState='Embedded'/>`,
    link('file:///Users/synthetic/Links/normal.png', ' StoredState="Normal"'),
    link('file:///Users/synthetic/Links/missing.png', ' StoredState="LinkMissing"'),
  ].join('');
  for (const options of [{}, { strict: true }, { strict: true, ordinaryVerification: true }]) {
    const result = await readIdml([xmlEntry('Spreads/Spread_1.xml', xml)], options);
    assert.deepEqual(result.paths, ['/Users/synthetic/Links/normal.png', '/Users/synthetic/Links/missing.png']);
    assert.deepEqual(result.notes, []);
  }
});

test('unsupported or malformed link URIs are unresolved notes, while valid file links are kept', async () => {
  const xml = [
    link('file:///Users/synthetic/Links/ok.png'),
    link('https://example.invalid/remote.png'),
    link('file://server/opt/synthetic/remote.png'),
    link('file:////opt/synthetic/extra-slashes.png'),
    link('file:/Users/synthetic/Links/bad%00escape.png'),
  ].join('');
  for (const options of [{}, { strict: true }, { strict: true, ordinaryVerification: true }]) {
    const result = await readIdml([xmlEntry('Spreads/Spread_1.xml', xml)], options);
    assert.deepEqual(result.notes, Array(4).fill('unsupported-declared-link-uri'));
    // The raw text pass is unchanged: it still reads the literal text inside the rejected value.
    assert.deepEqual(result.paths, ['/Users/synthetic/Links/ok.png', '/Users/synthetic/Links/bad%00escape.png']);
    assert.ok(!result.paths.some(found => found.includes('\0') || found.startsWith('/server') || found.startsWith('//')), 'no legacy decoding');
  }
});

test('without the in-process reader, unzip output given as a Buffer is decoded before both passes', async () => {
  const xml = [
    link('file:///Users/synthetic/Links/unzip-embedded.png', ' StoredState="Embedded"'),
    link('file:///Users/synthetic/Links/unzip-ok.png'),
  ].join('');
  for (const stdout of [Buffer.from(xml), xml]) {
    const unzip = [], notes = [];
    const context = load({
      decodeXMLPath, fileUriToPath,
      openInProcessZipArchive: async () => null,
      execFileAsync: async (command, args) => {
        unzip.push([command, ...args]);
        if (args[0] === '-l') return { stdout: '     1234  01-02-2026 10:00   Spreads/Spread_1.xml\n' };
        return { stdout };
      },
      extractLinkedAssetsRegex: async () => { throw new Error('unexpected raw-zip fallback'); },
    }, [], ['extractLinkedAssetsIdml']);
    const paths = Array.from(await context.extractLinkedAssetsIdml('/synthetic/Layout.idml',
      { strict: true, onUnresolvedDependency: note => notes.push(note) }));
    assert.deepEqual(paths, ['/Users/synthetic/Links/unzip-ok.png'], Buffer.isBuffer(stdout) ? 'Buffer' : 'string');
    assert.deepEqual(notes, []);
    assert.deepEqual(unzip, [['/usr/bin/unzip', '-l', '/synthetic/Layout.idml'],
      ['/usr/bin/unzip', '-p', '/synthetic/Layout.idml', 'Spreads/Spread_1.xml']]);
  }
});

test('every embedded <Link> tag is suppressed, whatever form its attributes take', async () => {
  const xml = [
    `<Link Self="e1" StoredState="Embedded" LinkResourceURI='file:///Users/synthetic/Links/single-quoted.png'/>`,
    link('file:///Users/synthetic/Links/before.png'),
    `<Link Self="e2" StoredState="Embedded" LinkResourceURI = "file:///Users/synthetic/Links/spaced.png"/>`,
    `<Link Self="e3" Name="/Users/synthetic/Links/name-only.png" StoredState="Embedded"/>`,
    link('file:///Users/synthetic/Links/after.png'),
    `<Link Self="e4" StoredState="Embedded" Name="/Users/synthetic/Links/trailing.png"/>`,
  ].join('');
  const onlyEmbedded = `<Link Self="e5" StoredState='Embedded' Name="/Users/synthetic/Links/alone.png"/>`;
  for (const options of [{}, { strict: true }, { strict: true, ordinaryVerification: true }]) {
    const result = await readIdml([xmlEntry('Spreads/Spread_1.xml', xml), xmlEntry('Spreads/Spread_2.xml', onlyEmbedded)], options);
    assert.deepEqual(result.paths, ['/Users/synthetic/Links/before.png', '/Users/synthetic/Links/after.png']);
    assert.deepEqual(result.notes, []);
  }
});

async function rejectedIdmlReads(entries) {
  const reads = [];
  const context = idmlContext(entries, reads);
  await assert.rejects(context.extractLinkedAssetsIdml('/synthetic/Layout.idml', { strict: true }),
    error => isParserAdmissionError(error));
  return reads;
}
function unzipIdml(listing, contents = {}) {
  const unzip = [];
  const context = load({
    decodeXMLPath, fileUriToPath, ADMISSION_LIMITS, admissionError, ZIP_INSPECTION_MESSAGE: 'synthetic admission',
    openInProcessZipArchive: async () => null,
    execFileAsync: async (_command, args) => {
      unzip.push(args.join(' '));
      if (args[0] === '-l') {
        // Raw listing text or a Buffer is returned as given.
        if (!Array.isArray(listing)) return { stdout: listing };
        return { stdout: listing.map(([size, name]) => `  ${size}  01-02-2026 10:00   ${name}`).join('\n') + '\n' };
      }
      return { stdout: contents[args.at(-1)] || '' };
    },
    extractLinkedAssetsRegex: async () => { throw new Error('unexpected raw-zip fallback'); },
  }, [], ['extractLinkedAssetsIdml']);
  return { unzip, run: () => context.extractLinkedAssetsIdml('/synthetic/Layout.idml', { strict: true }) };
}

test('a link-free entry over the per-entry limit is refused without being read, in both readers', async () => {
  const over = ADMISSION_LIMITS.idmlXmlEntryBytes + 1;
  assert.ok(over < ADMISSION_LIMITS.idmlXmlBytes);
  const declared = link('file:///Users/synthetic/Links/a.png');
  assert.deepEqual(await rejectedIdmlReads([xmlEntry('Resources/Styles.xml', '<Styles/>', over),
    xmlEntry('Spreads/Spread_1.xml', declared)]), []);
  const listed = unzipIdml([[over, 'Resources/Styles.xml'], [declared.length, 'Spreads/Spread_1.xml']],
    { 'Spreads/Spread_1.xml': declared });
  await assert.rejects(listed.run(), error => isParserAdmissionError(error));
  assert.deepEqual(listed.unzip, ['-l /synthetic/Layout.idml'], 'nothing is read after the listing');
});

test('uppercase .XML entries count against every budget, and link-free spellings are skipped but counted', async () => {
  const declared = link('file:///Users/synthetic/Links/a.png');
  const full = ADMISSION_LIMITS.idmlXmlEntryBytes;
  const tooMuch = Math.floor(ADMISSION_LIMITS.idmlXmlBytes / full) + 1;
  const uppercase = Array.from({ length: tooMuch }, (_, index) => `Stories/Story_${index}.XML`);
  // In-process reader: the aggregate budget includes uppercase and link-free spellings.
  assert.deepEqual(await rejectedIdmlReads([xmlEntry('./resources\\fonts.XML', declared, full),
    xmlEntry('./resources\\fonts.xml', declared, full), ...uppercase.slice(2).map(name => xmlEntry(name, declared, full))]), []);
  // unzip -l: the aggregate and the entry-count budgets.
  for (const listing of [uppercase.map(name => [full, name]),
    Array.from({ length: ADMISSION_LIMITS.idmlXmlEntries + 1 }, (_, index) => [1, `Stories/Story_${index}.XML`])]) {
    const listed = unzipIdml(listing);
    await assert.rejects(listed.run(), error => isParserAdmissionError(error));
    assert.deepEqual(listed.unzip, ['-l /synthetic/Layout.idml']);
  }
  // Within budget: uppercase entries are read, both link-free spellings are not.
  const entries = [xmlEntry('./resources\\fonts.XML', declared), xmlEntry('./resources\\fonts.xml', declared),
    xmlEntry('Spreads/Spread_1.XML', link('file:///Users/synthetic/Links/upper.png'))];
  const result = await readIdml(entries);
  assert.deepEqual(result.paths, ['/Users/synthetic/Links/upper.png']);
  assert.deepEqual(result.reads, ['Spreads/Spread_1.XML']);
  const listed = unzipIdml([[declared.length, './resources\\fonts.XML'], [10, 'Spreads/Spread_1.XML']],
    { 'Spreads/Spread_1.XML': link('file:///Users/synthetic/Links/upper.png') });
  assert.deepEqual(Array.from(await listed.run()), ['/Users/synthetic/Links/upper.png']);
  assert.deepEqual(listed.unzip, ['-l /synthetic/Layout.idml', '-p /synthetic/Layout.idml Spreads/Spread_1.XML']);
});

test('unzip -l rows without leading spaces or with two-digit years still count before any entry is read', async () => {
  const over = ADMISSION_LIMITS.idmlXmlEntryBytes + 1;
  const declared = link('file:///Users/synthetic/Links/listed.png');
  for (const listing of [
    `${over}  01-02-2026 10:00   Resources/Styles.xml\n      120  01-02-2026 10:00   Spreads/Spread_1.xml\n`,
    `  ${over}  01-02-26 10:00   Resources/Styles.xml\n      120  01-02-26 10:00   Spreads/Spread_1.xml\n`,
    `${'9'.repeat(400)}  01-02-26 10:00   Resources/Styles.xml\n`,
    Buffer.from(`${over}  01-02-26 10:00   Resources/Styles.xml\n`),
  ]) {
    const listed = unzipIdml(listing, { 'Spreads/Spread_1.xml': declared });
    await assert.rejects(listed.run(), error => isParserAdmissionError(error), String(listing).slice(0, 40));
    assert.deepEqual(listed.unzip, ['-l /synthetic/Layout.idml'], 'nothing is read after the listing');
  }
  // Within budget, the same row forms parse and are read normally.
  for (const listing of [
    `120  01-02-26 10:00   Spreads/Spread_1.xml\n  9  01-02-26 10:00   Resources/Styles.xml\n`,
    Buffer.from(`      120  01-02-26 10:00   Spreads/Spread_1.xml\n`),
  ]) {
    const listed = unzipIdml(listing, { 'Spreads/Spread_1.xml': declared });
    assert.deepEqual(Array.from(await listed.run()), ['/Users/synthetic/Links/listed.png']);
    assert.deepEqual(listed.unzip, ['-l /synthetic/Layout.idml', '-p /synthetic/Layout.idml Spreads/Spread_1.xml']);
  }
});

test('a quoted > before StoredState="Embedded" cannot hide an embedded tag', async () => {
  const xml = [
    `<Link Self="e1" Name="A > B /Users/synthetic/Links/quoted-double.png" StoredState="Embedded" LinkResourceURI="file:///Users/synthetic/Links/quoted-double.png"/>`,
    link('file:///Users/synthetic/Links/normal-1.png'),
    `<Link Self="e2" Name='A > B /Users/synthetic/Links/quoted-single.png' LinkResourceURI="file:///Users/synthetic/Links/quoted-single.png" StoredState="Embedded"/>`,
    link('file:///Users/synthetic/Links/normal-2.png'),
  ].join('');
  for (const options of [{}, { strict: true }, { strict: true, ordinaryVerification: true }]) {
    const result = await readIdml([xmlEntry('Spreads/Spread_1.xml', xml)], options);
    assert.deepEqual(result.paths, ['/Users/synthetic/Links/normal-1.png', '/Users/synthetic/Links/normal-2.png']);
    assert.deepEqual(result.notes, []);
  }
});

// --- 5. Redundant scans and one InDesign query per pre-package scan ----------

test('the pre-package saved-byte scan keeps .indd and .idml; the lsof snapshot drops .idml', () => {
  const snapshot = /const LINKABLE_EXTS_SNAPSHOT = new Set\((\[[^\]]*\])\);/.exec(main);
  assert.deepEqual(JSON.parse(snapshot[1].replace(/'/g, '"')), ['.ai', '.indd', '.pdf', '.afdesign', '.afpub', '.afphoto']);
  const prePackage = /const LINKED_ASSET_REGEX = \/.+\/gi;\n {2}const LINKABLE_EXTENSIONS = new Set\((\[[^\]]*\])\);/.exec(main);
  assert.ok(prePackage, 'the regex and extension set stay adjacent');
  assert.deepEqual(JSON.parse(prePackage[1].replace(/'/g, '"')), ['.ai', '.indd', '.idml', '.pdf', '.afdesign', '.afpub', '.afphoto']);
  // The double-check still reads both through extractLinkedAssets, sharing one snapshot.
  assert.match(main, /let inDesignLiveSnapshot = null;\n\s+const loadInDesignLiveSnapshot = query => \(inDesignLiveSnapshot \|\|= query\(\)\);/);
  assert.match(main, /documentScopedOnly: true,\n\s+loadInDesignLiveSnapshot,\n\s+\}\);/);
  assert.match(topLevelFunction('extractLinkedAssets'), /case '\.indd':\n\s+case '\.idml':\n\s+return await extractLinkedAssetsInDesign\(filePath, \{ \.\.\.options, strict \}\);/);
});

test('the pre-package saved-byte scan still reads .indd media, multi-extension and closed-file links', () => {
  const literal = /const LINKED_ASSET_REGEX = \/(.+)\/gi;\n {2}const LINKABLE_EXTENSIONS = /.exec(main)[1];
  // Synthetic saved .indd bytes: no InDesign is queried, as for a closed file.
  const savedBytes = ['SYNTHETIC-INDD', '/Users/synthetic/Media/clip.mp4', '/Volumes/Studio/Media/take.mov',
    '/Users/synthetic/Links/cover.ai.png', '/Users/synthetic/Links/closed-placed.tif', ''].join('\0');
  assert.deepEqual(savedBytes.match(new RegExp(literal, 'gi')), ['/Users/synthetic/Media/clip.mp4',
    '/Volumes/Studio/Media/take.mov', '/Users/synthetic/Links/cover.ai.png', '/Users/synthetic/Links/closed-placed.tif']);
  // It runs before the double-check, which still shares one InDesign snapshot.
  const pass2 = main.indexOf('const LINKABLE_EXTENSIONS = new Set(');
  const pass3 = main.indexOf('let inDesignLiveSnapshot = null;');
  assert.ok(pass2 > 0 && pass3 > pass2);
});

function inDesignExtractor(output) {
  const queries = [];
  let order = 0;
  const context = load({
    fileURLToPath, normalizeTrackedFilePath, fs: { existsSync: () => true },
    execAsync: async () => ({ stdout: '/Applications/Adobe InDesign 2026/Adobe InDesign.app/Contents/MacOS/Adobe InDesign\n' }),
    execFileAsync: async () => { throw new Error('unexpected inventory'); },
    beginInDesignObservation: () => ({ sequence: ++order }),
    extractLinkedAssetsRegex: async () => ['/Users/synthetic/regex-fallback.png'],
    runOsascriptInPrivateTemp: async (build, entryName) => {
      queries.push([entryName, Object.keys(build({ resolveScriptPath: name => '/private/synthetic/' + name }))]);
      await tick();
      return { stdout: output };
    },
  }, ['INDD_APPLESCRIPT', 'INDD_ACTIVE_SESSION_JAVASCRIPT'], ['buildInDesignActiveSessionScripts', 'extractLinkedAssetsInDesign', ...PARSERS]);
  return { context, queries };
}

test('two .indd files in one scan share one InDesign query; each keeps only its own links', async () => {
  const output = [
    'DOC\t/Users/synthetic/A.indd\tA.indd\tfalse\ttrue\t1',
    'LINK\t/Users/synthetic/A.indd\tA.indd\t/Users/synthetic/Links/a.png\tfalse\ttrue',
    'DOC\t/Users/synthetic/B.indd\tB.indd\ttrue\tfalse\t1',
    'LINK\t/Users/synthetic/B.indd\tB.indd\t/Users/synthetic/Links/b.png\ttrue\tfalse',
    'END\t2\t2\t2\t0',
  ].join('\n');
  const { context, queries } = inDesignExtractor(output);
  let snapshot = null;
  const loadInDesignLiveSnapshot = query => (snapshot ||= query());
  const orders = [];
  const options = { documentScopedOnly: true, loadInDesignLiveSnapshot,
    onInDesignDirtyDocument: (_doc, order) => orders.push(order.sequence) };
  const [a, b] = await Promise.all(['/Users/synthetic/A.indd', '/Users/synthetic/B.indd']
    .map(file => context.extractLinkedAssetsInDesign(file, options)));
  assert.deepEqual([Array.from(a), Array.from(b)], [['/Users/synthetic/Links/a.png'], ['/Users/synthetic/Links/b.png']]);
  assert.deepEqual(queries, [['crate-indd-query.applescript', ['crate-indd-active-session.jsx', 'crate-indd-query.applescript']]]);
  assert.deepEqual(orders, [1], 'the shared snapshot keeps the order taken before its one query');
  // Without a shared loader each file queries on its own, as before.
  await context.extractLinkedAssetsInDesign('/Users/synthetic/A.indd', { documentScopedOnly: true });
  await context.extractLinkedAssetsInDesign('/Users/synthetic/B.indd', { documentScopedOnly: true });
  assert.equal(queries.length, 3);
});

test('a shared query failure reaches every file that uses it, without an unhandled rejection', async () => {
  const { context, queries } = inDesignExtractor('');
  context.runOsascriptInPrivateTemp = async (_build, entryName) => {
    queries.push(entryName);
    await tick();
    throw Object.assign(new Error('synthetic'), { code: -1743 });
  };
  let snapshot = null;
  const loadInDesignLiveSnapshot = query => (snapshot ||= query());
  for (const file of ['/Users/synthetic/A.indd', '/Users/synthetic/B.indd']) {
    await assert.rejects(context.extractLinkedAssetsInDesign(file, { strict: true, loadInDesignLiveSnapshot }), /indesign-access-denied/);
  }
  assert.deepEqual(queries, ['crate-indd-query.applescript']);
});

// --- 6. Concurrent live-app polling -----------------------------------------

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
function pollFixture({ native = ['Adobe Photoshop', 'Adobe InDesign'], recovering = false } = {}) {
  const events = [], applied = [], observed = [], cleared = [], errors = [], breadcrumbs = [];
  const gates = { illustrator: gate(), photoshop: gate(), indesign: gate() };
  const state = { current: true, illustrator: { running: true, activeState: { documents: [], links: [], diagnostics: {} } } };
  const snapshots = new Map([['p', { activationToken: 4, current: '/Users/synthetic/A.ai' }]]);
  const context = load({
    psInProgress: new Set(), psInProgressEntries: new Map(), illustratorContinuationSnapshots: snapshots,
    watchingActivationTokens: new Map([['p', 4]]),
    console: { log: noop, warn: noop, error: (...args) => errors.push(args.join(' ')) },
    getFreshActiveWatchingProject: () => (state.current ? {} : null), isActiveWatchingProject: () => true,
    getProjectByIdFast: () => ({ files: [], pendingFiles: [] }),
    getIllustratorActivationScope: () => ({ status: recovering ? 'recovering-explicit' : 'ready' }),
    clearIllustratorContinuationSnapshot: (...args) => cleared.push(args),
    recordLiveAppStatusBreadcrumb: (_id, appFamily) => breadcrumbs.push(appFamily),
    logLiveAppDiagnostic: noop, logLiveAppEvidenceUnavailable: noop, redactFigmaLogText: value => value,
    getSafeLiveAppUnavailableReason: () => 'synthetic', getIllustratorSnapshotFailureReason: () => 'synthetic',
    queryIllustratorActiveState: async () => {
      events.push('illustrator:start');
      const result = await gates.illustrator.promise;
      events.push('illustrator:end');
      if (result instanceof Error) throw result;
      return result;
    },
    updateIllustratorActivationScope: () => ({ ready: true, project: {} }),
    createIllustratorLiveEvidenceRecords: () => [{ app: 'illustrator' }],
    formatLiveAppSkipCounts: () => '', normalizeLiveAppStatusErrorCategory: () => null,
    isIllustratorDirectPathFallbackRecovery: () => false, mergeLiveAppStatusCounts: () => ({}), countLiveAppStatusReasons: () => ({}),
    getNativeProcessCommands: async () => { events.push('native'); return native; },
    execAsync: async command => { events.push(`spawn:${/Adobe \w+/.exec(command)[0]}`); return { stdout: '' }; },
    PS_DOJAVASCRIPT: '', psDoJavascriptAS: () => '', LIVE_APP_OBSERVER_METHODS: {}, INDD_APPLESCRIPT: '',
    runOsascriptInPrivateTemp: async (_build, entryName) => {
      const app = entryName.startsWith('crate-ps') ? 'photoshop' : 'indesign';
      events.push(`${app}:start`);
      const stdout = await gates[app].promise;
      events.push(`${app}:end`);
      return { stdout };
    },
    createLinkedAssetLiveEvidenceRecord: ({ filePath }) => ({ app: 'photoshop', filePath }),
    beginInDesignObservation: () => ({ sequence: 1 }), normalizeTrackedFilePath, getExplicitWorkingFileIdentity: () => null,
    parseInDesignActiveSessionOutput: () => ({ documents: [], links: [], diagnostics: {} }),
    parseDependableInDesignBaselineSnapshot: () => ({}),
    createInDesignLiveEvidenceRecords: () => [{ app: 'indesign' }],
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    captureProjectOperation: () => ({ current: () => true, currentIgnoringScope: () => true, adoptScope: () => true, close: noop }),
    applyLiveAppEvidenceRefresh: async (_id, records) => { applied.push(Array.from(records, record => record.app)); return { stagedByApp: [], stagedCount: 0 }; },
    observeIllustratorWorkingSourceContinuation: (...args) => observed.push(args),
  }, [], ['createPsInProgressEntry', 'clearPsInProgressEntry', 'pollPsForProjectCore']);
  const poll = (generation = 1) => context.pollPsForProjectCore('p', 4, generation, () => state.current);
  return { context, poll, events, applied, observed, cleared, errors, breadcrumbs, gates, state };
}

test('all three apps are read concurrently and their records are applied in a fixed order', async () => {
  const f = pollFixture();
  const polling = f.poll();
  await settle();
  assert.deepEqual(f.events, ['illustrator:start', 'native', 'native', 'photoshop:start', 'indesign:start'],
    'Photoshop and InDesign start while Illustrator is still reading');
  f.gates.indesign.release('');
  f.gates.photoshop.release('/Users/synthetic/ps.png\n');
  await settle();
  assert.deepEqual(f.applied, [], 'nothing is published before every app settles');
  f.gates.illustrator.release(f.state.illustrator);
  await polling;
  assert.deepEqual(f.applied, [['illustrator', 'photoshop', 'indesign']]);
  assert.equal(f.observed.length, 1);
  assert.equal(f.context.psInProgress.size, 0);
});

test('a standalone Illustrator recovery read finishes before Photoshop and InDesign start', async () => {
  const f = pollFixture({ recovering: true });
  const polling = f.poll(null);
  await settle();
  assert.deepEqual(f.events, ['illustrator:start']);
  assert.equal(f.context.psInProgressEntries.get('p').awaitingRecoveryRead, true);
  f.gates.illustrator.release(f.state.illustrator);
  await settle();
  assert.deepEqual(f.events, ['illustrator:start', 'illustrator:end', 'native', 'native', 'photoshop:start', 'indesign:start']);
  f.gates.photoshop.release('');
  f.gates.indesign.release('');
  await polling;
  assert.deepEqual(f.applied, [['illustrator', 'indesign']]);
  // A stale recovery read starts neither of the other apps.
  const stale = pollFixture({ recovering: true });
  const stalePoll = stale.poll(null);
  await settle();
  stale.gates.illustrator.release({ stale: true });
  await stalePoll;
  assert.deepEqual(stale.events, ['illustrator:start', 'illustrator:end']);
  assert.deepEqual(stale.applied, []);
  assert.equal(stale.cleared.length, 1, 'the continuation snapshot is retired');
});

test('access lapsing during the concurrent reads publishes nothing', async () => {
  const f = pollFixture();
  const polling = f.poll();
  await settle();
  const before = f.breadcrumbs.length;
  f.state.current = false;
  f.gates.photoshop.release('/Users/synthetic/ps.png\n');
  f.gates.indesign.release('');
  f.gates.illustrator.release(f.state.illustrator);
  await polling;
  assert.deepEqual(f.breadcrumbs.slice(before), [], 'nothing is recorded after access changed');
  assert.deepEqual([f.applied, f.observed], [[], []]);
  assert.equal(f.cleared.length, 1);
  assert.deepEqual(f.errors, []);
});

test('a stale or failed Illustrator read ends the poll after the other apps settle, before any publication', async () => {
  for (const outcome of [{ stale: true }, new Error('synthetic illustrator failure')]) {
    const f = pollFixture();
    const polling = f.poll();
    await settle();
    f.gates.illustrator.release(outcome);
    await settle();
    assert.equal(f.context.psInProgress.size, 1, 'the poll waits for Photoshop and InDesign to settle');
    f.gates.photoshop.release('/Users/synthetic/ps.png\n');
    f.gates.indesign.release('');
    await polling;
    assert.deepEqual([f.applied, f.observed], [[], []]);
    assert.equal(f.cleared.length, 1, 'the previous continuation snapshot is retired');
    assert.equal(f.errors.length, outcome instanceof Error ? 1 : 0);
    assert.equal(f.context.psInProgress.size, 0);
  }
});

test('a failing Photoshop branch cannot end the poll before Illustrator settles', async () => {
  const f = pollFixture();
  f.context.recordLiveAppStatusBreadcrumb = (_id, appFamily) => {
    if (appFamily === 'photoshop') throw new Error('synthetic breadcrumb failure');
    f.breadcrumbs.push(appFamily);
  };
  const polling = f.poll();
  await settle();
  f.gates.indesign.release('');
  await settle();
  assert.equal(f.context.psInProgress.size, 1);
  f.gates.illustrator.release(f.state.illustrator);
  await polling;
  assert.ok(f.breadcrumbs.includes('illustrator'), 'Illustrator finished its own reading');
  assert.deepEqual(f.applied, [], 'the failed poll publishes nothing, as before');
  assert.equal(f.errors.length, 1);
});

test('without a native process list the legacy spawns keep their one-app-at-a-time order', async () => {
  const f = pollFixture({ native: null });
  const polling = f.poll();
  await settle();
  assert.deepEqual(f.events, ['illustrator:start', 'native', 'native']);
  f.gates.illustrator.release({ running: false, activeState: { documents: [], links: [] } });
  await polling;
  assert.deepEqual(f.events, ['illustrator:start', 'native', 'native', 'illustrator:end', 'spawn:Adobe Photoshop', 'spawn:Adobe InDesign']);
});
