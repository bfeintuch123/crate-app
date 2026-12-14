'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizePsdExternalPath } = require('../parsers/xml-path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const main = read('main.js');
const script = vm.runInNewContext(main.match(/const PS_DOJAVASCRIPT = ([\s\S]*?\x60);/)[1]);
function fn(name) {
  const start = main.search(new RegExp('^(async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, name);
  return main.slice(start, main.indexOf('\n}', start) + 2);
}

test('ExtendScript uses ES3 syntax and no document selection or modern collection APIs', () => {
  assert.doesNotMatch(script, /\b(let|const|class|Set|Map|async|await|activeDocument|JSON|Object)\b|=>|\x60|\.\.\.|\?\.|\?\?/);
  assert.doesNotMatch(script, /\.(includes|indexOf|startsWith|endsWith|trim|forEach|map|filter|reduce|some|every|find|bind)\(/);
  assert.doesNotMatch(script, /,\s*[\]}]/);
  assert.match(script, /executeActionGet\(/);
});

const smart = fileReference => ({ kind: 'smart', smartObject: { fileReference } });
function descriptor(fields) {
  return {
    hasKey: key => Object.hasOwn(fields, key),
    getInteger: key => fields[key],
    getBoolean: key => fields[key],
    getObjectValue: key => descriptor(fields[key]),
    getType: key => typeof fields[key],
    getPath(key) {
      if (fields[key] instanceof Error) throw fields[key];
      return fields[key];
    },
    getString: key => fields[key],
  };
}

// Record calls outside the script. ExtendScript's error recovery must not
// swallow assertions about the order or scope of a Photoshop reference.
function runPhotoshop(docs, mode = 'normal') {
  const queries = [], domReads = [];
  let selections = 0;
  const app = {
    set activeDocument(value) { selections++; },
    documents: docs.map((doc, index) => ({
      name: doc.name,
      get layers() { domReads.push(index + 1); return doc.dom || []; },
    })),
  };
  class ActionReference {
    operations = [];
    putProperty(...args) { this.operations.push(['property', ...args]); }
    putIndex(...args) { this.operations.push(['index', ...args]); }
    putEnumerated(...args) { this.operations.push(['target', ...args]); }
  }
  const am = {
    ActionReference, charIDToTypeID: id => id, stringIDToTypeID: id => id,
    DescValueType: { ALIASTYPE: 'object', STRINGTYPE: 'string' },
    executeActionGet({ operations }) {
      queries.push(operations);
      const key = operations[0][2];
      if (mode === 'throw') throw new Error('no ActionManager');
      if (key === 'numberOfDocuments') return descriptor({ [key]: docs.length });
      const doc = docs[operations.at(-1)[2] - 1];
      if (doc.broken) throw new Error('unavailable document');
      if (key === 'NmbL') return descriptor({ [key]: doc.count });
      if (key === 'hasBackgroundLayer') return descriptor({ [key]: !!doc.background });
      const layer = doc.layers?.[operations[1][2]] || {};
      if (layer[key] instanceof Error) throw layer[key];
      return descriptor(layer);
    },
  };
  const result = vm.runInNewContext(script, {
    app, LayerKind: { SMARTOBJECT: 'smart' }, ...(mode === 'missing' ? {} : am),
  }, { timeout: 5000 });
  assert.equal(selections, 0);
  return { result, queries, domReads };
}

test('PSD and PSB use flat property reads including background, group interiors and last layer', () => {
  const logo = '/Users/Synthetic/ 你好 world.png ';
  const { result, queries, domReads } = runPhotoshop([
    { name: 'one.psd', count: 6, background: true, layers: {
      0: { smartObject: { link: { fsName: logo }, fileReference: '/ignored' } },
      1: { layerSection: 'group' }, 2: { layerSection: 'group' },
      3: { smartObject: { fileReference: 'embedded.png' }, smartObjectMore: { link: '/nested.jpg' } },
      4: { layerSection: 'end' }, 5: { layerSection: 'end' },
      6: { smartObject: { fileReference: { fsName: '/last.png' } } },
    } },
    { name: 'two.psb', count: 5, layers: {
      1: { smartObject: { link: logo } },
      2: { smartObject: { fileReference: 'logo.png' } },
      3: { smartObject: { link: '../relative.jpg', fileReference: 'file:////Users/a%20b.png' } },
      4: { smartObject: { link: '/unsafe\n/injected.png' } },
      5: { smartObject: { link: '/end.png\0' } },
    } },
  ]);
  assert.equal(result, [logo, '/nested.jpg', '/last.png', 'file:////Users/a%20b.png', '/end.png'].join('\n'));
  assert.deepEqual(domReads, []);
  const expected = [[['property', 'Prpr', 'numberOfDocuments'], ['target', 'capp', 'Ordn', 'Trgt']]];
  for (const [d, start, end, more] of [[1, 0, 6, [3]], [2, 1, 5, [2, 4]]]) {
    const document = ['index', 'Dcmn', d];
    for (const key of ['NmbL', 'hasBackgroundLayer']) expected.push([['property', 'Prpr', key], document]);
    for (let i = start; i <= end; i++) {
      const layer = ['index', 'Lyr ', i];
      expected.push([['property', 'Prpr', 'smartObject'], layer, document]);
      if (more.includes(i)) expected.push([['property', 'Prpr', 'smartObjectMore'], layer, document]);
    }
  }
  assert.deepEqual(queries, expected);
});

test('missing aliases and unavailable smartObjectMore leave later layers on ActionManager', () => {
  const link = new Error('General Photoshop error occurred');
  const { result, queries, domReads } = runPhotoshop([{ count: 4, layers: {
    1: { smartObject: { link, fileReference: '/reference.png' } },
    2: { smartObject: { link }, smartObjectMore: { link: '/more.png' } },
    3: { smartObject: { link }, smartObjectMore: new Error('unavailable property') },
    4: { smartObject: { link: { fsName: '/later.png' } } },
  } }]);
  assert.equal(result, '/reference.png\n/more.png\n/later.png');
  assert.deepEqual(queries.filter(q => q[0][2] === 'smartObjectMore').map(q => q[1][2]), [2, 3]);
  assert.deepEqual(domReads, []);
});

test('bounded document and layer scans stop even for oversized descriptors', () => {
  const docs = Array.from({ length: 65 }, () => ({ count: 0 }));
  docs[0] = { count: 999999, layers: {
    20000: { smartObject: { link: '/limit' } }, 20001: { smartObject: { link: '/over' } },
  } };
  const { queries, result, domReads } = runPhotoshop(docs);
  assert.equal(result, '/limit');
  assert.equal(queries.length, 1 + 2 * 64 + 20000);
  assert.deepEqual(queries.at(-1).at(-1), ['index', 'Dcmn', 64]);
  assert.deepEqual(domReads, []);
});

test('only the failed document uses nested DOM layers unless AM fails globally', () => {
  const docs = [
    { broken: true, dom: [{ layers: [{ layers: [smart('/a'), smart('logo.png'), smart('/a')] }] }] },
    { count: 1, layers: { 1: { smartObject: { link: '/b' } } }, dom: [smart('/c'), smart('/a')] },
  ];
  const partial = runPhotoshop(docs);
  assert.deepEqual(partial.domReads, [1]);
  assert.equal(partial.result, '/a\n/b');
  for (const mode of ['missing', 'throw']) {
    const fallback = runPhotoshop(docs, mode);
    assert.deepEqual(fallback.domReads, [1, 2]);
    assert.equal(fallback.result, '/a\n/c');
  }
});

function extraction(overrides = {}) {
  const context = vm.createContext({
    normalizePsdExternalPath, path, PS_DOJAVASCRIPT: script,
    fs: { existsSync: p => p !== '/missing' }, ...overrides,
  });
  vm.runInContext(['psDoJavascriptAS', 'parsePhotoshopLiveScriptPaths', 'extractLinkedAssetsPhotoshop',
    'extractLinkedAssets'].map(fn).join('\n'), context);
  return context;
}

test('live stdout accepts local paths only, preserving literal percent signs, whitespace and Unicode', () => {
  const { parsePhotoshopLiveScriptPaths } = extraction();
  for (const empty of [null, undefined, '', 42]) assert.deepEqual([...parsePhotoshopLiveScriptPaths(empty)], []);
  const output = [
    '/Users/ 夢 .png \0\0', 'file:////Users/%20%E5%A4%A2%20.png%20', '/Users/a%20b',
    'file://localhost/Users/a%20b', '/Users/a b', 'file://remote/share', 'file:///a%09b',
    'file:///a%7Fb', '/a\u0085b', '/a\rb', '/a\0b', '/a\tb', 'logo.png', '../a', '',
  ].join('\r\n');
  assert.deepEqual([...parsePhotoshopLiveScriptPaths(output)],
    ['/Users/ 夢 .png ', '/Users/a%20b', '/Users/a b']);
});

for (const [ext, commands] of [['psd', ['aDoBe Photoshop 2026']], ['psb', null], ['psb', []]]) {
  test('live extraction uses snapshot or ps for ' + ext + ' with ' + JSON.stringify(commands), async () => {
    const file = '/Users/synthetic.' + ext;
    const calls = [];
    const isCurrent = () => true;
    const context = extraction({
      getNativeProcessCommands: async () => { calls.push('snapshot'); return commands; },
      execAsync: async command => { calls.push(command); return { stdout: 'Adobe Photoshop' }; },
      runOsascriptInPrivateTemp: async (build, name, options) => {
        calls.push(name, options.isCurrent === isCurrent, build({ resolveScriptPath: p => '/tmp/' + p })['crate-ps-scan.js'] === script);
        return { stdout: file + '\n/missing\nfile:////Users/a%20b.png\r\n/Users/a b.png\n' };
      },
    });
    const result = await context.extractLinkedAssets(file, { isCurrent });
    const running = !commands || commands.length > 0;
    assert.deepEqual([...result], running ? ['/Users/a b.png'] : []);
    assert.deepEqual(calls, ['snapshot',
      ...(!commands ? ["/bin/ps ax -o command= 2>/dev/null | grep -i 'Adobe Photoshop' | grep -v grep"] : []),
      ...(running ? ['crate-ps-scan.applescript', true, true] : [])]);
  });
}

test('strict and document-scoped scans never request broad observation', async () => {
  let snapshots = 0;
  const context = extraction({ getNativeProcessCommands: async () => { snapshots++; return []; } });
  for (const options of [{ strict: true }, { documentScopedOnly: true }]) {
    assert.deepEqual([...await context.extractLinkedAssets('/a.psb', options)], []);
  }
  assert.equal(snapshots, 0);
});

test('cancellation at each await prevents stale launches, results and failure callbacks', async () => {
  for (const stop of ['before', 'snapshot', 'ps', 'script', 'cancelled']) {
    let current = stop !== 'before';
    const calls = [];
    const step = name => { calls.push(name); if (name === stop) current = false; };
    const context = extraction({
      getNativeProcessCommands: async () => { step('snapshot'); return null; },
      execAsync: async () => { step('ps'); return { stdout: 'Adobe Photoshop' }; },
      runOsascriptInPrivateTemp: async () => {
        step('script');
        if (stop === 'cancelled') { current = false; throw new Error('cancelled during temp write'); }
        return { stdout: '/asset.png' };
      },
    });
    const result = await context.extractLinkedAssets('/a.psd', {
      isCurrent: () => current, onOrdinaryScanFailure: () => calls.push('failure'),
    });
    assert.deepEqual([...result], []);
    assert.deepEqual(calls, ['snapshot', 'ps', 'script'].slice(0, ['before', 'snapshot', 'ps', 'script', 'cancelled'].indexOf(stop)));
  }
});

test('pre-package and watcher keep private script pairs, cancellation and normalized output', () => {
  const scan = main.slice(main.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  for (const [src, kind, predicate, output] of [
    [scan, 'scan', 'operationCurrent', 'psPaths'],
    [fn('pollPsForProjectCore'), 'poll', 'pollCurrent', 'psOut'],
    [fn('extractLinkedAssetsPhotoshop'), 'scan', 'options.isCurrent', 'stdout'],
  ]) {
    const start = src.indexOf("'crate-ps-" + kind + ".js': PS_DOJAVASCRIPT");
    assert.ok(start > 0);
    const block = src.slice(start - 100, start + 560);
    assert.match(block, /await runOsascriptInPrivateTemp\(/);
    assert.ok(block.includes("'crate-ps-" + kind + ".applescript': psDoJavascriptAS(resolveScriptPath('crate-ps-" + kind + ".js'))"));
    assert.ok(block.includes('isCurrent: ' + predicate));
    assert.ok(block.includes('parsePhotoshopLiveScriptPaths(' + output + ')'));
  }
});

test('native helper stays free of OSA APIs and production PSD and UUID counts are stable', () => {
  for (const file of fs.readdirSync(path.join(root, 'native/crate-helper'))) {
    if (file.endsWith('.swift')) assert.doesNotMatch(read('native/crate-helper/' + file), /OSAKit|OSAScript|NSAppleScript/);
  }
  const sources = main + read('parsers/psd.js') + read('parsers/add-files-psd-worker.js');
  assert.equal(sources.match(/\breadPsd\(/g).length, 7);
  assert.equal(sources.match(/require\(['"]ag-psd(?:\/|['"])/g).length, 5);
  assert.equal(main.match(/\bcrypto\.randomUUID\(\)/g).length, 19);
});

test('pre-package cancellation during a private script write cleans up without launching osascript', async () => {
  const start = main.indexOf("const runningRows = await getInScanRunningApps(['Adobe Photoshop'])");
  const end = main.indexOf('if (!operationCurrent()) return;', main.indexOf('runOsascriptInPrivateTemp(', start));
  assert.ok(start > 0 && end > start);
  const calls = [];
  let current = true;
  const context = extraction({
    operationCurrent: () => current,
    getInScanRunningApps: async () => [{ cmd: 'Adobe Photoshop' }],
    TEMP_SCRIPT_DIR_PREFIX: 'crate-script-', TEMP_SCRIPT_DIR_MODE: 0o700, TEMP_SCRIPT_FILE_MODE: 0o600,
    os: { tmpdir: () => '/synthetic' },
    fs: {
      mkdtempSync: prefix => prefix + 'private', chmodSync() {},
      promises: {
        writeFile: async file => { calls.push(path.basename(file)); current = false; },
        rm: async folder => calls.push(folder),
      },
    },
    execFileAsync: async command => { calls.push(command); return { stdout: '' }; },
  });
  vm.runInContext(fn('safeTempScriptName') + '\n' + fn('runOsascriptInPrivateTemp'), context);
  await vm.runInContext('(async () => {\n' + main.slice(start, end) + '\n}\n})()', context);
  assert.deepEqual(calls, ['crate-ps-scan.js', 'crate-ps-scan.applescript', '/synthetic/crate-script-private']);
});
