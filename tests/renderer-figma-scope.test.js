const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createUiSmoothnessFixture } = require('./ui-smoothness-fixture');

function createElementStub(tagName = 'div') {
  const classes = new Set();
  const listeners = {};
  const attributes = {};
  const element = {
    tagName: tagName.toUpperCase(),
    style: {},
    children: [],
    dataset: {},
    listeners,
    focused: false,
    value: '',
    checked: false,
    disabled: false,
    inert: false,
    open: false,
    ownerDocument: null,
    focusableElements: [],
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
        if (shouldAdd) classes.add(name);
        else classes.delete(name);
        return shouldAdd;
      },
      contains: (name) => classes.has(name),
    },
    contains: node => !!node && (node === element || element.children.some(child => child === node || child.contains?.(node))),
    appendChild: child => {
      if (child?.parentNode && child.parentNode !== element && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      const currentIndex = element.children.indexOf(child);
      if (currentIndex >= 0) element.children.splice(currentIndex, 1);
      element.children.push(child);
      if (child) child.parentNode = element;
      return child;
    },
    insertBefore: (child, reference) => {
      if (!reference) return element.appendChild(child);
      if (child?.parentNode && child.parentNode !== element && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      const currentIndex = element.children.indexOf(child);
      if (currentIndex >= 0) element.children.splice(currentIndex, 1);
      const referenceIndex = element.children.indexOf(reference);
      element.children.splice(referenceIndex < 0 ? element.children.length : referenceIndex, 0, child);
      if (child) child.parentNode = element;
      return child;
    },
    removeChild: child => {
      const index = element.children.indexOf(child);
      if (index >= 0) element.children.splice(index, 1);
      if (child?.parentNode === element) child.parentNode = null;
      if (child?.contains?.(element.ownerDocument?.activeElement)) element.ownerDocument.activeElement = element.ownerDocument.body;
      return child;
    },
    replaceChild: (next, previous) => {
      const index = element.children.indexOf(previous);
      if (index >= 0) element.children[index] = next;
      if (previous?.parentNode === element) previous.parentNode = null;
      if (previous?.contains?.(element.ownerDocument?.activeElement)) element.ownerDocument.activeElement = element.ownerDocument.body;
      if (next) next.parentNode = element;
      return previous;
    },
    replaceChildren: (...children) => {
      for (const child of [...element.children]) element.removeChild(child);
      children.filter(Boolean).forEach(child => element.appendChild(child));
    },
    addEventListener: (type, fn) => {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter(listener => listener !== fn);
    },
    dispatchEvent: event => {
      const normalizedEvent = typeof event === 'string' ? { type: event } : event;
      for (const fn of listeners[normalizedEvent.type] || []) fn(normalizedEvent);
    },
    click: () => element.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} }),
    focus: () => {
      if (!element.isConnected || element.disabled) return;
      if (element.ownerDocument?.activeElement) element.ownerDocument.activeElement.focused = false;
      element.focused = true;
      if (element.ownerDocument) element.ownerDocument.activeElement = element;
    },
    setAttribute: (name, value) => { attributes[name] = String(value); },
    getAttribute: name => attributes[name],
    removeAttribute: name => { delete attributes[name]; },
    querySelector: selector => {
      if (selector.startsWith('[data-render-key="')) {
        const key = selector.slice(18, -2);
        return element.children.find(child => child.dataset?.renderKey === key) || null;
      }
      if (selector === '.project-pill' && html.includes('project-pill')) {
        if (!element.projectPill) {
          element.projectPill = createElementStub('span');
          element.projectPill.ownerDocument = element.ownerDocument;
          element.appendChild(element.projectPill);
        }
        return element.projectPill;
      }
      if (
        selector === '.btn-accept-pending'
        || selector === '.btn-reject-pending'
        || selector === '.app-file-remove'
        || selector === '.project-pill'
        || selector === '.project-delete'
      ) {
        return { addEventListener: () => {} };
      }
      for (const child of element.children) {
        if (child.matches?.(selector)) return child;
        const match = child.querySelector?.(selector);
        if (match) return match;
      }
      return null;
    },
    querySelectorAll: selector => {
      if (selector.includes('button')) return element.focusableElements;
      if (selector === '[data-render-key]') return createNodeList(element.children);
      return [];
    },
    matches: selector => selector === '[data-render-key]' ? !!element.dataset.renderKey
      : selector.startsWith('.') ? String(element.className || '').split(/\s+/).includes(selector.slice(1)) || classes.has(selector.slice(1))
      : element.tagName.toLowerCase() === selector,
    closest: selector => element.matches(selector) ? element : element.parentNode?.closest?.(selector) || null,
  };

  let html = '';
  let text = '';
  Object.defineProperty(element, 'isConnected', { get: () => !!element.ownerDocument?.body?.contains(element) });
  Object.defineProperty(element, 'parentElement', { get: () => element.parentNode || null });
  const htmlEscape = value => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
  Object.defineProperty(element, 'textContent', {
    get: () => text,
    set: value => {
      text = String(value ?? '');
      html = htmlEscape(text);
    },
  });
  Object.defineProperty(element, 'innerHTML', {
    get: () => html,
    set: value => {
      html = String(value ?? '');
      text = html;
      element.replaceChildren();
    },
  });

  return element;
}

function getElementTreeText(element) {
  if (!element) return '';
  return [element.textContent || '', ...(element.children || []).map(getElementTreeText)].join(' ');
}

function createNodeList(items = []) {
  const nodeList = {
    length: items.length,
    item: index => items[index] || null,
    entries: () => items.entries(),
    forEach: callback => items.forEach(callback),
    keys: () => items.keys(),
    values: () => items.values(),
    [Symbol.iterator]: () => items[Symbol.iterator](),
  };
  items.forEach((item, index) => { nodeList[index] = item; });
  return nodeList;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createDocumentStub(elements = {}, options = {}) {
  const listeners = {};
  const body = createElementStub('body');
  let document;
  const attach = element => {
    if (element) element.ownerDocument = document;
    return element;
  };
  const getElementById = id => {
    if (!elements[id] && options.createMissingIds) {
      elements[id] = attach(createElementStub());
      elements[id].id = id;
      body.appendChild(elements[id]);
    }
    return attach(elements[id] || null);
  };

  document = {
    getElementById,
    listeners,
    activeElement: body,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    querySelector: selector => {
      if (selector.startsWith('#')) return getElementById(selector.slice(1));
      if (selector === '.app-content') return getElementById('app-content');
      if (selector === '.package-review-modal') return attach(options.packageReviewDialog || null);
      if (selector === '.app-tab[data-tab="projects"]') {
        return attach((options.tabs || []).find(tab => tab.dataset.tab === 'projects') || null);
      }
      if (selector === '.app-tab[data-tab="current-project"]') {
        return attach((options.tabs || []).find(tab => tab.dataset.tab === 'current-project') || null);
      }
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.app-tab') return createNodeList(options.tabs || []);
      if (selector === '.tab-content') return createNodeList(options.tabContents || []);
      if (selector === '.asset-filter') return createNodeList(options.assetFilters || []);
      return createNodeList();
    },
    createElement: tagName => attach(createElementStub(tagName)),
    body,
  };
  body.ownerDocument = document;
  for (const [id, element] of Object.entries(elements)) {
    attach(element); element.id = id;
    if (!element.parentNode) body.appendChild(element);
  }
  for (const element of [
    ...(options.tabs || []),
    ...(options.tabContents || []),
    ...(options.assetFilters || []),
    options.packageReviewDialog,
  ].filter(Boolean)) {
    attach(element);
    if (!element.parentNode) body.appendChild(element);
  }
  return document;
}

function createInteractiveRendererDom() {
  const elements = {
    'app-sidebar': createElementStub('aside'),
    'app-main': createElementStub('main'),
    'app-content': createElementStub('main'),
    'tab-projects': createElementStub('section'),
    'tab-current-project': createElementStub('section'),
    'tab-settings': createElementStub('section'),
    'asset-review-search': createElementStub('input'),
    'btn-package': createElementStub('button'),
    'btn-change-dest': createElementStub('button'),
    'btn-cancel-package': createElementStub('button'),
    'btn-back-package': createElementStub('button'),
    'btn-toggle-package-contents': createElementStub('button'),
    'package-review-contents': createElementStub(),
    'btn-confirm-package': createElementStub('button'),
    'toggle-package-folders': createElementStub('input'),
    'toggle-package-review-folders': createElementStub('input'),
    'package-review-organization-status': createElementStub(),
    'btn-skip-existing-assets': createElementStub('button'),
    'btn-include-existing-assets': createElementStub('button'),
    'modal-existing-assets': createElementStub(),
    'existing-assets-modal-count': createElementStub(),
    'existing-assets-modal-list': createElementStub(),
    'modal-package': createElementStub(),
    'modal-progress': createElementStub(),
    'modal-success': createElementStub(),
    'package-details': createElementStub('details'),
    'package-details-summary': createElementStub('summary'),
    'btn-success-done': createElementStub('button'),
    'btn-open-folder': createElementStub('button'),
    'modal-upgrade': createElementStub(),
    'btn-dismiss-upgrade': createElementStub('button'),
    'modal-delete-confirm': createElementStub(),
    'modal-edit-figma-link': createElementStub(),
    'modal-clear-all': createElementStub(),
    'modal-v2-results': createElementStub(),
  };
  for (const id of [
    'modal-existing-assets',
    'modal-package',
    'modal-progress',
    'modal-success',
    'modal-upgrade',
    'modal-delete-confirm',
    'modal-edit-figma-link',
    'modal-clear-all',
    'modal-v2-results',
  ]) {
    elements[id].classList.add('hidden');
  }
  elements['modal-package'].focusableElements = [
    elements['btn-back-package'],
    elements['package-review-contents'],
    elements['btn-toggle-package-contents'],
    elements['btn-change-dest'],
    elements['toggle-package-review-folders'],
    elements['btn-cancel-package'],
    elements['btn-confirm-package'],
  ];
  elements['modal-existing-assets'].focusableElements = [
    elements['btn-skip-existing-assets'],
    elements['btn-include-existing-assets'],
  ];
  elements['modal-upgrade'].focusableElements = [elements['btn-dismiss-upgrade']];
  elements['package-details'].classList.add('hidden');
  elements['package-details-summary'].closest = selector => (
    selector === '.hidden' && elements['package-details'].classList.contains('hidden')
      ? elements['package-details']
      : null
  );
  elements['modal-success'].focusableElements = [
    elements['package-details-summary'],
    elements['btn-success-done'],
    elements['btn-open-folder'],
  ];
  const tabs = ['projects', 'current-project', 'settings'].map(tabName => {
    const tab = createElementStub('button');
    tab.dataset.tab = tabName;
    if (tabName === 'projects') tab.classList.add('active');
    return tab;
  });
  const tabContents = ['projects', 'current-project', 'settings'].map(tabName => {
    const tabContent = elements[`tab-${tabName}`];
    tabContent.id = `tab-${tabName}`;
    if (tabName === 'projects') tabContent.classList.add('active');
    return tabContent;
  });
  const assetFilters = ['all', 'missing', 'existing', 'added', 'excluded'].map(filter => {
    const button = createElementStub('button');
    button.dataset.assetFilter = filter;
    if (filter === 'all') {
      button.classList.add('active');
      button.setAttribute('aria-pressed', 'true');
    } else {
      button.setAttribute('aria-pressed', 'false');
    }
    return button;
  });
  const packageReviewDialog = createElementStub();
  const document = createDocumentStub(elements, {
    createMissingIds: true,
    tabs,
    tabContents,
    assetFilters,
    packageReviewDialog,
  });
  return { document, elements, tabs, tabContents, assetFilters, packageReviewDialog };
}

function createPackageDetailsDom() {
  const elements = {
    'package-details': createElementStub('details'),
    'package-details-included': createElementStub(),
    'package-details-sources': createElementStub(),
    'package-details-review': createElementStub(),
    'package-details-issues': createElementStub('ul'),
  };
  elements['package-details'].classList.add('hidden');
  elements['package-details-issues'].classList.add('hidden');
  return { document: createDocumentStub(elements), elements };
}

function loadRendererHelpers(document = createDocumentStub(), windowOverrides = {}, contextOverrides = {}) {
  // Existing workspace tests run as an authenticated account; gate tests supply their own snapshot.
  if (windowOverrides.crate && !windowOverrides.crate.getAccount) {
    windowOverrides.crate.getAccount = async () => ({ revision: 1, state: 'signed_in', canUseWorkspace: true, identity: { id: 'test-account', email: 'pilot@example.test' }, message: '' });
    windowOverrides.crate.onAccountChanged = () => {};
  }
  const context = {
    console,
    document,
    window: windowOverrides,
    setTimeout,
    clearTimeout,
    Date,
    ...contextOverrides,
  };
  vm.createContext(context);
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  vm.runInContext(appJs, context, { filename: 'renderer/app.js' });
  if (context.window.crate && typeof context.window.crate.getAssetWorkspace !== 'function') {
    context.window.crate.getAssetWorkspace = async projectId => {
      const projects = vm.runInContext('state.projects', context);
      const project = projects.find(item => item.id === projectId) || context.testProject;
      const present = (file, index) => ({
        name: file.name,
        ext: file.ext || path.extname(file.name || ''),
        embedded: file.embedded === true,
        linked: file.linked === true,
        appFamily: file.appFamily || file.captureEvidence?.appFamily || null,
        sourceName: file.sourceName || file.captureEvidence?.sourceName || null,
        assetOrigin: file.assetOrigin,
        projectRole: file.projectRole,
        protectedSource: file.protectedSource === true || file.projectRole === 'source',
        excluded: (project?.excludedAssetKeys || []).includes(file.fileId || file.path),
        visualIdentity: file.visualIdentity || file.fileId || `opaque-${index}-${file.name || 'file'}`,
        visualRevision: file.visualRevision || `revision-${index}-${file.name || 'file'}`,
        sourceIndex: index,
      });
      return {
        projectId,
        files: (project?.files || []).map(present),
        pendingFiles: (project?.pendingFiles || []).map(present),
      };
    };
  }
  // Correction 1 (F1): main presents the Existing Assets choice in the
  // workspace (presentable and the batch key); the renderer opens the prompt
  // only from that.  These fixtures model a settled population with no Figma
  // import owed, so a workspace read for a decision-required project carries
  // main's presentation unless the test supplies its own.
  if (context.window.crate && typeof context.window.crate.getAssetWorkspace === 'function') {
    const readWorkspace = context.window.crate.getAssetWorkspace;
    context.window.crate.getAssetWorkspace = async (projectId, ...rest) => {
      const workspace = await readWorkspace(projectId, ...rest);
      if (!workspace || typeof workspace !== 'object' || 'existingAssetsDecision' in workspace) return workspace;
      const projects = vm.runInContext('state.projects', context) || [];
      const project = projects.find(item => item && item.id === projectId);
      if (project?.assetBaseline?.status !== 'decision-required') return workspace;
      return { ...workspace, existingAssetsDecision: { presentable: true, key: syntheticPopulationKey(projectId) } };
    };
  }
  return context;
}

function syntheticPopulationKey(projectId) {
  return `synthetic-population:${projectId}`;
}

function cloneTestValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function createPendingBatchProject(id = 'pending-batch-project') {
  return {
    id,
    name: 'Pending Batch Project',
    type: 'branding',
    status: 'watching',
    files: [{
      path: '/synthetic/Working.ai',
      name: 'Working.ai',
      ext: '.ai',
      source: 'manual-browse',
      assetOrigin: 'added',
      projectRole: 'source',
    }],
    pendingFiles: Array.from({ length: 4 }, (_, index) => ({
      path: `/synthetic/Needs_${index + 1}.png`,
      name: `Needs_${index + 1}.png`,
      ext: '.png',
      source: 'ai-linked',
      captureState: 'pending',
      captureEvidence: {
        appFamily: 'illustrator',
        sourceName: 'Working.ai',
        reason: 'linked-asset-observed',
      },
    })),
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
}

function createPendingBatchBridge(project, {
  allowedPaths = null,
  beforeAccept = null,
  omitPresentationIdentity = false,
} = {}) {
  let persisted = cloneTestValue(project);
  const calls = [];
  const allowed = allowedPaths ? new Set(allowedPaths) : null;
  const targetFor = file => file.path || file.visualIdentity || file.fileId || null;
  const present = (file, sourceIndex) => ({
    name: file.name,
    ext: file.ext,
    assetOrigin: file.assetOrigin,
    projectRole: file.projectRole,
    protectedSource: file.projectRole === 'source',
    visualIdentity: omitPresentationIdentity ? null : (file.visualIdentity || file.fileId || file.path || null),
    visualRevision: `revision:${file.visualIdentity || file.fileId || file.path || file.name}`,
    sourceIndex,
  });
  const findPending = target => persisted.pendingFiles.find(file => (
    file.path === target || file.visualIdentity === target || file.fileId === target
  ));
  const bridge = {
    getProjects: async () => [cloneTestValue(persisted)],
    getAssetWorkspace: async projectId => ({
      projectId,
      files: persisted.files.map(present),
      pendingFiles: persisted.pendingFiles.map(present),
    }),
    acceptPending: async (projectId, target) => {
      calls.push({ action: 'acceptPending', projectId, target });
      if (beforeAccept) await beforeAccept();
      const file = findPending(target);
      if (!file || (allowed && !allowed.has(targetFor(file)))) return null;
      persisted.pendingFiles = persisted.pendingFiles.filter(candidate => candidate !== file);
      persisted.files.push({ ...file, captureState: 'ready', acceptedPending: true });
      return {
        files: cloneTestValue(persisted.files),
        pendingFiles: cloneTestValue(persisted.pendingFiles),
      };
    },
    rejectPending: async (projectId, target) => {
      calls.push({ action: 'rejectPending', projectId, target });
      const file = findPending(target);
      if (!file || (allowed && !allowed.has(targetFor(file)))) return cloneTestValue(persisted.pendingFiles);
      persisted.pendingFiles = persisted.pendingFiles.filter(candidate => candidate !== file);
      persisted.excludedAssetKeys.push(file.path || file.visualIdentity || file.fileId);
      return cloneTestValue(persisted.pendingFiles);
    },
  };
  return { bridge, calls, getPersisted: () => persisted };
}

async function loadPendingBatchFixture(options = {}) {
  const { document, elements } = createInteractiveRendererDom();
  const project = options.project || createPendingBatchProject(options.id);
  const batch = createPendingBatchBridge(project, options);
  const renderer = loadRendererHelpers(document, { crate: batch.bridge });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.assetReviewOpen = true;
  `, renderer);
  await renderer.renderFiles();
  return { document, elements, project, renderer, ...batch };
}

test('renderer defaults a missing package organization preference to folders', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.getPackageOutputLayoutMode({}), 'by-extension-v1');
  assert.equal(
    renderer.getPackageOutputLayoutMode({ packageOutputLayoutMode: 'flat' }),
    'flat'
  );
  assert.equal(
    renderer.getPackageOutputLayoutMode({ packageOutputLayoutMode: 'corrupt-layout-value' }),
    'flat'
  );
});

test('renderer log sanitizer removes complete quoted private paths containing spaces', () => {
  const renderer = loadRendererHelpers();
  const privatePath = '/private/tmp/neutral client/file.fig';
  const output = renderer.sanitizeRendererLogText(`scan failed "${privatePath}"`);

  assert.match(output, /redacted-path/);
  assert.equal(output.includes(privatePath), false);
  assert.equal(output.includes('neutral client/file.fig'), false);
});

test('renderer log sanitizer removes complete unquoted private paths containing spaces', () => {
  const renderer = loadRendererHelpers();
  const privatePath = '/Users/synthetic/Private Project/hero.v2 final.fig';
  const output = renderer.sanitizeRendererLogText(`scan failed ${privatePath} while scanning project.`);

  assert.equal(output, 'scan failed [redacted-path]');
  assert.equal(output.includes(privatePath), false);
  assert.equal(output.includes('Project/hero.v2'), false);
  assert.equal(output.includes('final.fig'), false);
});

test('renderer log sanitizer removes quoted private paths containing delimiter characters', () => {
  const renderer = loadRendererHelpers();
  const cases = [
    "ENOENT: open '/tmp/synthetic/Designer's Work/hero.v2 final.fig'",
    'ENOENT: open "/tmp/synthetic/Client "Final"/file.fig"',
    'ENOENT: open `/tmp/synthetic/Client `Final/file.fig`',
    "ENOENT: open '/tmp/synthetic/Private\nProject/file.fig'",
    "ENOENT: open '/TMP/synthetic/Private\r\nProject/file.fig'",
    "ENOENT: open '/uSeRs/synthetic/Private Project/file.fig'",
  ];

  for (const input of cases) {
    const output = renderer.sanitizeRendererLogText(input);
    assert.equal(output, 'ENOENT: open [redacted-path]');
    assert.equal(output.includes("s Work"), false);
    assert.equal(output.includes('final.fig'), false);
    assert.equal(output.includes('Project/file.fig'), false);
  }
});

test('renderer log sanitizer removes quoted and unquoted compound credential values', () => {
  const renderer = loadRendererHelpers();
  const credential = 'neutralOpaqueValue864';

  for (const input of [
    `scan failed {"authorizationHeader":"${credential}"}`,
    `scan failed authorizationHeader=Basic ${credential}`,
    `scan failed {"cookieHeader":"${credential}"}`,
  ]) {
    const output = renderer.sanitizeRendererLogText(input);
    assert.match(output, /redacted/);
    assert.equal(output.includes(credential), false);
  }
});

test('renderer Figma scope helper defaults missing or invalid scope to Current Page Only', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.getProjectFigmaScopeMode({}), 'current-page');
  assert.equal(renderer.getProjectFigmaScopeMode({
    figmaScopeMode: 'legacy-entire-file',
    figmaSession: { scopeMode: 'entire-file' },
  }), 'current-page');
  assert.equal(renderer.getProjectFigmaScopeLabel({
    figmaSession: { scopeMode: 'entire-file', trackedFiles: [] },
  }), 'Current Page Only (locked at session start)');
});

test('renderer Figma scope helper preserves explicit scope choices', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.getProjectFigmaScopeMode({ figmaScopeMode: 'entire-file' }), 'entire-file');
  assert.equal(renderer.getProjectFigmaScopeLabel({ figmaScopeMode: 'entire-file' }), 'Entire File');
  assert.equal(renderer.getProjectFigmaScopeMode({ figmaScopeMode: 'current-page' }), 'current-page');
  assert.equal(renderer.getProjectFigmaScopeLabel({
    figmaScopeMode: 'current-page',
    figmaSession: {
      trackedFiles: [{ lockedPageName: 'Page One' }],
    },
  }), 'Current Page Only - Page One');
});

test('renderer only shows package review Figma scope for Figma context', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.projectHasFigmaContext({
    type: 'presentation',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [],
    files: [{
      name: 'Crate PowerPoint QA.pptx',
      ext: '.pptx',
      source: 'manual-browse',
    }],
  }), false);

  assert.equal(renderer.projectHasFigmaContext({
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ status: 'tracked' }],
    files: [],
  }), true);

  assert.equal(renderer.projectHasFigmaContext({
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [],
    files: [{
      name: 'Petra_Logo_Group_1.png',
      ext: '.png',
      source: 'figma-auto',
      figmaFileKey: 'FIG22',
      figmaPageName: 'Page One',
    }],
  }), true);
});

test('renderer accepts modern Figma URL shapes that the main process parses', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.isValidFigmaUrl('https://www.figma.com/design/Petra_logo-File_123/Petra-Logo?node-id=2-1'), true);
  assert.equal(renderer.isValidFigmaUrl('https://figma.com/file/HashKey_456/Petra#node-id=2-1'), true);
  assert.equal(renderer.isValidFigmaUrl('figma://design/Desktop-Key_789/Petra?pageId=1-1'), true);
  assert.equal(renderer.isValidFigmaUrl('figma://open?url=https%3A%2F%2Fwww.figma.com%2Fproto%2FPrototype-Route_123%2FPetra%3Fnode-id%3D2-1%26file-key%3DPetra_logo-File_123'), true);
  assert.equal(renderer.isValidFigmaUrl('figma://open?file-id=Petra_logo-File_123&node-id=2-1'), true);
  assert.equal(renderer.isValidFigmaUrl('https://example.com/design/Petra_logo-File_123/Petra-Logo?node-id=2-1'), false);
});

test('Figma link preflight deadline stays below the renderer project-creation boundary', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  // PR-5: the whole link check (quick requests plus a nested node's streamed
  // read, 30 s to its first byte) stays below the creation boundary.
  const mainMatch = mainSource.match(/const FIGMA_LINK_PREFLIGHT_DEADLINE_MS = ([\d_]+);/);
  // Bryant D-timeout: the longer boundary applies only when a Figma link is
  // supplied; creation without one keeps today's 30 s.
  const rendererMatch = rendererSource.match(/const PROJECT_CREATION_FIGMA_REQUEST_TIMEOUT_MS = ([\d_]+);/);
  const plainMatch = rendererSource.match(/const PROJECT_CREATION_REQUEST_TIMEOUT_MS = ([\d_]+);/);
  assert.ok(mainMatch);
  assert.ok(rendererMatch);
  assert.ok(plainMatch);
  const preflightMs = Number(mainMatch[1].replace(/_/g, ''));
  const creationMs = Number(rendererMatch[1].replace(/_/g, ''));
  assert.ok(preflightMs >= 30_000, 'the check covers the 30 s first-byte limit');
  assert.ok(preflightMs < creationMs);
  assert.equal(creationMs, 60_000);
  assert.equal(Number(plainMatch[1].replace(/_/g, '')), 30_000);
});

test('Edit Figma Link keeps the saved URL out of the renderer and preserves it when blank', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const calls = [];
  const project = {
    id: 'project-private-link',
    name: 'Private Link',
    status: 'watching',
    files: [],
    pendingFiles: [],
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ key: 'PRIVATE22', url: 'https://www.figma.com/file/PRIVATE22/Should-Never-Render' }],
    figmaSession: { trackedFiles: [] },
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      setProjectFigmaLink: async (projectId, payload) => {
        calls.push({ projectId, payload });
        return { success: true };
      },
      getProjects: async () => [],
    },
  });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]', renderer);

  const opener = document.querySelector('#files-figma-scope');
  opener.focus();
  renderer.openEditFigmaLinkModal(project.id);
  assert.equal(elements['edit-figma-url'].value, '');
  assert.equal(elements['edit-figma-url'].focused, true);
  assert.equal(elements['modal-edit-figma-link']._crateOpener, opener);

  elements['edit-figma-scope'].value = 'entire-file';
  await renderer.saveEditFigmaLinkModal();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{
    projectId: project.id,
    payload: {
      action: 'preserve',
      scopeMode: 'entire-file',
    },
  }]);
});

test('Edit Figma Link markup offers explicit replacement and removal controls', () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

  assert.match(indexHtml, /blank keeps current/);
  assert.match(indexHtml, /id="btn-edit-figma-remove"/);
  assert.match(indexHtml, /Replace Figma URL \(blank keeps current\)/);
});

test('Edit Figma Link refuses arbitration without staging hidden state', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'edit-link-arbitration-project', files: [], pendingFiles: [] };
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    activeModalLease = { id: 'modal-existing-assets', sessionId: 41 };
  `, renderer);
  elements['modal-existing-assets'].classList.remove('hidden');

  assert.equal(renderer.openEditFigmaLinkModal(project.id), false);
  assert.equal(vm.runInContext('state.editFigmaProjectId', renderer), null);
  assert.equal(elements['modal-edit-figma-link'].classList.contains('hidden'), true);
});

test('Edit Figma Link async completion cannot close a newer modal session', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'edit-link-async-project', files: [], pendingFiles: [], figmaScopeMode: 'current-page' };
  let resolveSave;
  const renderer = loadRendererHelpers(document, {
    crate: {
      setProjectFigmaLink: () => new Promise(resolve => { resolveSave = resolve; }),
      getProjects: async () => [{ ...project, name: 'refreshed' }],
    },
  });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]', renderer);
  assert.equal(renderer.openEditFigmaLinkModal(project.id), true);

  const savePromise = renderer.saveEditFigmaLinkModal();
  await new Promise(resolve => setTimeout(resolve, 0));
  renderer.closeEditFigmaLinkModal();
  resolveSave({ success: true });

  assert.equal(await savePromise, false);
  assert.equal(elements['modal-edit-figma-link'].classList.contains('hidden'), true);
});

test('renderer Figma scope helper does not call pending or unresolved locks locked', () => {
  const renderer = loadRendererHelpers();

  assert.equal(renderer.getProjectFigmaScopeLabel({
    figmaScopeMode: 'current-page',
    figmaSession: {
      trackedFiles: [{ lockStatus: 'pending', requestedNodeId: '1:2' }],
    },
  }), 'Current Page Only (resolving page lock)');
  assert.equal(renderer.getProjectFigmaScopeLabel({
    figmaScopeMode: 'current-page',
    figmaSession: {
      trackedFiles: [{ lockStatus: 'unresolved', warning: 'Current Page Only could not be locked.' }],
      warnings: ['Current Page Only could not be locked.'],
    },
  }), 'Current Page Only (page lock unresolved)');
});

test('renderer Figma scan status shows page-lock warning before metadata fallback error', () => {
  const elements = {
    'figma-scan-status': createElementStub(),
  };
  const renderer = loadRendererHelpers(createDocumentStub(elements));

  renderer.updateFigmaScanStatus({
    filesFound: 1,
    assetsFound: 0,
    errors: ['Metadata fetch failed for tracked file [redacted]; proceeding to extraction anyway.'],
    warning: 'Current Page Only could not be locked from the tracked Figma URL. No Figma assets will be captured for this file in this session.',
    timestamp: Date.UTC(2026, 5, 17, 12, 0, 0),
  });

  assert.match(elements['figma-scan-status'].textContent, /1 files, 0 assets/);
  assert.match(elements['figma-scan-status'].textContent, /Current Page Only could not be locked/);
  assert.equal(elements['figma-scan-status'].textContent.includes('Metadata fetch failed'), false);
});

test('renderer Figma scan status shows privacy-safe candidate diagnostics', () => {
  const elements = {
    'figma-scan-status': createElementStub(),
  };
  const renderer = loadRendererHelpers(createDocumentStub(elements));

  renderer.updateFigmaScanStatus({
    filesFound: 2,
    assetsFound: 0,
    errors: ['Metadata fetch failed for tracked file [redacted]; proceeding to extraction anyway.'],
    warning: 'Current Page Only could not read the tracked Figma file. No Figma assets will be captured for this file in this session.',
    candidateDiagnostics: {
      candidateCount: 2,
      candidateSourceCounts: { 'prototype-route': 1, 'canonical-param': 1 },
      parsedScopeCounts: { withPageOrNode: 2, withoutPageOrNode: 0 },
      metadataStatusCounts: { failed: 2 },
      metadataFailureReasonCounts: { 'access-denied': 1, 'file-not-found': 1 },
      fileFetchStatusCounts: { failed: 2 },
      fileFetchFailureReasonCounts: { 'access-denied': 2 },
      lockStatusCounts: { unresolved: 2 },
      statusReasonCounts: { 'figma-current-page-file-fetch-failed': 2 },
      assetResultCounts: { withAssets: 0, withoutAssets: 2 }
    },
    timestamp: Date.UTC(2026, 5, 17, 12, 0, 0),
  });

  const text = elements['figma-scan-status'].textContent;
  assert.match(text, /2 files, 0 assets/);
  assert.match(text, /Figma candidate check: 2 candidates/);
  assert.match(text, /sources prototype-route 1, canonical-param 1/);
  assert.match(text, /page\/node parsed 2/);
  assert.match(text, /metadata ok 0\/failed 2/);
  assert.match(text, /metadata reasons access-denied 1, file-not-found 1/);
  assert.match(text, /file ok 0\/failed 2/);
  assert.match(text, /file reasons access-denied 2/);
  assert.equal(text.includes('figma.com'), false);
  assert.equal(text.includes('token'), false);
  assert.equal(text.includes('Bearer'), false);
  assert.equal(text.includes('1:1'), false);
});

test('Figma scan lifecycle uses the single status announcement without duplicate toasts', () => {
  const { document, elements } = createInteractiveRendererDom();
  const handlers = {};
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: noOp,
    onFigmaAuthError: noOp,
    onFigmaScanStarted: handler => { handlers.started = handler; },
    onFigmaScanComplete: handler => { handlers.complete = handler; },
    onFigmaScanError: handler => { handlers.error = handler; },
  } });

  renderer.setupMainProcessListeners();
  handlers.started({ timestamp: Date.UTC(2026, 5, 17, 12, 0, 0) });
  assert.match(elements['figma-scan-status'].textContent, /Scan started/);
  assert.equal(elements['toast-message'], undefined);

  handlers.complete({
    filesFound: 2,
    assetsFound: 1,
    addedCount: 1,
    timestamp: Date.UTC(2026, 5, 17, 12, 1, 0),
  });
  assert.match(elements['figma-scan-status'].textContent, /Scan completed/);
  assert.equal(elements['toast-message'], undefined);

  handlers.complete({
    filesFound: 2,
    assetsFound: 0,
    warning: 'Current Page Only could not be locked.',
    timestamp: Date.UTC(2026, 5, 17, 12, 2, 0),
  });
  assert.match(elements['figma-scan-status'].textContent, /could not be locked/);
  assert.equal(elements['toast-message'], undefined);

  handlers.error({ error: 'Figma is unavailable' });
  assert.match(elements['figma-scan-status'].textContent, /Figma is unavailable/);
  assert.equal(elements['toast-message'], undefined);
});

for (const [label, result, expectedMessage] of [
  ['already in progress', { triggered: 0, inFlight: true }, 'Figma scan already in progress'],
  ['no active projects', { triggered: 0, skipped: 0, inFlight: false }, 'No active projects to scan'],
]) {
  test(`Scan Now routes the ${label} result through the sole status announcement`, async () => {
    const { document, elements } = createInteractiveRendererDom();
    const renderer = loadRendererHelpers(document, { crate: {
      figmaScanNow: async () => result,
    } });

    renderer.setupEventListeners();
    const scanHandler = elements['btn-figma-scan-now'].listeners.click[0];
    await scanHandler();

    assert.equal(elements['figma-scan-status'].textContent, expectedMessage);
    assert.equal(elements['toast-message'], undefined);
  });
}

test('Package Details shows the no-issue state without issue messages', () => {
  const { document, elements } = createPackageDetailsDom();
  const renderer = loadRendererHelpers(document);

  renderer.renderPackageDetails({ copiedCount: 2, embeddedCount: 0, errors: [] });

  assert.equal(elements['package-details'].open, false);
  assert.equal(elements['package-details-included'].textContent, '2 files included');
  assert.equal(elements['package-details-review'].textContent, 'No issues found');
  assert.equal(elements['package-details-issues'].children.length, 0);
  assert.equal(elements['package-details-issues'].classList.contains('hidden'), true);
  assert.equal(elements['package-details'].classList.contains('hidden'), false);
});

test('Package Details shows one sanitized issue message', () => {
  const { document, elements } = createPackageDetailsDom();
  const renderer = loadRendererHelpers(document);

  renderer.renderPackageDetails({
    copiedCount: 1,
    embeddedCount: 0,
    errors: ['Could not inspect embedded media in Presentation1.pptx.'],
  });

  assert.equal(elements['package-details-review'].textContent, '1 issue need review');
  assert.equal(elements['package-details-issues'].children.length, 1);
  assert.equal(
    elements['package-details-issues'].children[0].textContent,
    'Could not inspect embedded media in Presentation1.pptx.'
  );
  assert.equal(elements['package-details-issues'].classList.contains('hidden'), false);
});

test('Package Details shows multiple sanitized issue messages', () => {
  const { document, elements } = createPackageDetailsDom();
  const renderer = loadRendererHelpers(document);

  renderer.renderPackageDetails({
    copiedCount: 1,
    embeddedCount: 0,
    errors: [
      'Could not inspect embedded media in Presentation1.pptx.',
      'Could not extract embedded media image2.png from Presentation1.pptx.',
    ],
  });

  assert.equal(elements['package-details-review'].textContent, '2 issues need review');
  assert.deepEqual(
    elements['package-details-issues'].children.map(child => child.textContent),
    [
      'Could not inspect embedded media in Presentation1.pptx.',
      'Could not extract embedded media image2.png from Presentation1.pptx.',
    ]
  );
});

test('renderer refreshes changed Package Review inline and requires a second Package Now click', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'package-review-project',
    name: 'Package Review Project',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Review_Project.ai', ext: '.ai' },
      { name: 'Review_Initial.png', ext: '.png' },
      { name: 'Review_Added_After_Review.png', ext: '.png' },
    ],
  };
  const firstReview = {
    token: '00000000-0000-4000-8000-000000000101',
    projectId: project.id,
    files: project.files.slice(0, 2),
    totalFiles: 2,
    folderName: 'Package Review Project_2026-08-02',
  };
  const refreshedReview = {
    token: '00000000-0000-4000-8000-000000000102',
    projectId: project.id,
    files: project.files,
    totalFiles: 3,
    folderName: 'Package Review Project_2026-08-02_1',
  };
  const packageCalls = [];
  const disabledDuringPackageCalls = [];
  let prepareCalls = 0;
  const crateBridge = {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => {
      prepareCalls++;
      return firstReview;
    },
    getProjects: async () => [project],
    packageProject: async (...args) => {
      packageCalls.push(args);
      disabledDuringPackageCalls.push(elements['btn-confirm-package'].disabled);
      return packageCalls.length === 1
        ? { error: 'package_review_changed', reason: 'package_destination_changed', review: refreshedReview }
        : { error: 'limit_reached', packageLimit: 25, daysLeft: 1 };
    },
  };
  const renderer = loadRendererHelpers(document, { crate: crateBridge });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-package'].focus();
  assert.equal(await renderer.showPackageModal(), true);
  assert.equal(elements['modal-file-list'].children.length, 2);
  assert.equal(elements['modal-folder-name'].textContent, firstReview.folderName);
  await renderer.confirmPackage();

  assert.equal(packageCalls.length, 1);
  assert.deepEqual(disabledDuringPackageCalls, [true]);
  assert.equal(packageCalls[0][2], firstReview.token);
  assert.equal(
    elements['modal-package-review-message'].textContent,
    'Your project changed. Review the updated files before packaging.'
  );
  assert.equal(elements['modal-package-review-message'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package-review-message'].focused, true);
  assert.equal(elements['modal-file-list'].children.length, 3);
  assert.equal(elements['modal-folder-name'].textContent, refreshedReview.folderName);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), refreshedReview.token);

  await renderer.confirmPackage();
  assert.equal(packageCalls.length, 2);
  assert.equal(packageCalls[1][2], refreshedReview.token);
  assert.equal(prepareCalls, 1);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), true);
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), false);
  assert.equal(document.activeElement, elements['btn-dismiss-upgrade']);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);

  elements['btn-dismiss-upgrade'].click();
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(document.activeElement, elements['btn-package']);
});

test('renderer presents the required Existing Assets decision with source-safe copy and trapped focus', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'existing-assets-decision-project',
    name: 'Existing Assets Decision',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Existing Project.ai', path: '/synthetic/Existing Project.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      {
        name: 'Existing Linked.png', path: '/synthetic/Existing Linked.png', ext: '.png',
        assetOrigin: 'existing', projectRole: 'asset',
        captureEvidence: { appFamily: 'illustrator', sourceName: 'Existing Project.ai' },
      },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
  `, renderer);
  document.querySelector('#tab-current-project').classList.add('active');

  await renderer.renderFiles();

  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['existing-assets-modal-count'].textContent, 'Include or exclude all existing assets in this project.');
  assert.equal(elements['existing-assets-modal-title'].textContent, '1 existing asset found');
  assert.equal(elements['existing-assets-modal-source'].textContent, 'Illustrator · Existing Project.ai');
  assert.equal(elements['existing-assets-modal-list'].children.length, 1);
  assert.equal(elements['existing-assets-modal-list'].children[0].children[1].textContent, 'Existing Linked.png');
  assert.equal(getElementTreeText(elements['existing-assets-modal-list']).includes('Illustrator'), true);
  assert.equal(document.activeElement, elements['btn-include-existing-assets']);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);

  elements['btn-include-existing-assets'].focus();
  const forwardTab = {
    type: 'keydown',
    key: 'Tab',
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-existing-assets'].dispatchEvent(forwardTab);
  assert.equal(forwardTab.defaultPrevented, true);
  assert.equal(document.activeElement, elements['btn-skip-existing-assets']);
});

test('Skip existing assets saves an explicit skip without opening the detailed review workspace', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'review-later-includes-existing',
    files: [{ name: 'Existing.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const skippedProject = {
    ...project,
    assetBaseline: { status: 'skipped', decision: 'skip', establishedAt: 1 },
  };
  const decisions = [];
  const renderer = loadRendererHelpers(document, { crate: {
    setExistingAssetsDecision: async (projectId, decision) => {
      decisions.push([projectId, decision]);
      return { success: true, project: skippedProject };
    },
    getProjects: async () => [skippedProject],
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  await renderer.showExistingAssetsDecisionModal(project);
  renderer.setupEventListeners();

  await elements['btn-skip-existing-assets'].listeners.click[0]();

  assert.deepEqual(decisions, [[project.id, 'skip']]);
  assert.equal(vm.runInContext('state.assetReviewOpen', renderer), false);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('Figma initial choice includes explicitly and explains the already-included batch state', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'figma-initial-choice', name: 'Synthetic Figma', status: 'watching',
    files: Array.from({ length: 20 }, (_, index) => ({
      name: `Asset ${index}.png`, path: `/synthetic/Asset ${index}.png`,
      source: 'figma-auto', assetOrigin: 'existing', projectRole: 'asset',
    })), pendingFiles: [], excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const included = { ...project, assetBaseline: { ...project.assetBaseline, status: 'included', decision: 'include' } };
  const decisions = [];
  const renderer = loadRendererHelpers(document, { crate: {
    setExistingAssetsDecision: async (...args) => { decisions.push(args); return { success: true, project: included }; },
    getProjects: async () => [included],
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  document.querySelector('#tab-current-project').classList.add('active');
  await renderer.renderFiles();
  renderer.setupEventListeners();
  assert.equal(elements['existing-assets-modal-title'].textContent, '20 existing assets found');
  assert.equal(elements['btn-include-all-existing'].disabled, true);
  assert.equal(elements['btn-include-all-existing'].textContent, 'All Existing Included');
  assert.equal(elements['btn-include-all-existing'].getAttribute('aria-label'), 'All existing assets are already included');
  await elements['btn-include-existing-assets'].listeners.click[0]();
  assert.deepEqual(decisions, [[project.id, 'include', syntheticPopulationKey(project.id)]]);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('repaired Figma decision includes partial and fully skipped assets in its choice', async () => {
  for (const skippedCount of [1, 2]) {
    for (const decision of ['include', 'skip']) {
      const { document, elements } = createInteractiveRendererDom();
      const files = [0, 1].map(index => ({
        name: `Existing ${index}.png`, path: `/synthetic/Existing ${index}.png`,
        source: 'figma-auto', assetOrigin: 'existing', projectRole: 'asset',
      }));
      const project = {
        id: `repaired-${skippedCount}-${decision}`, status: 'watching', files, pendingFiles: [],
        excludedAssetKeys: files.slice(0, skippedCount).map(file => file.path),
        assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
      };
      const saved = {
        ...project, excludedAssetKeys: decision === 'skip' ? files.map(file => file.path) : [],
        assetBaseline: { ...project.assetBaseline, status: decision === 'skip' ? 'skipped' : 'included', decision },
      };
      const decisions = [];
      const renderer = loadRendererHelpers(document, { crate: {
        setExistingAssetsDecision: async (...args) => { decisions.push(args); return { success: true, project: saved }; },
        getProjects: async () => [saved],
      } });
      renderer.testProject = project;
      vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
      document.querySelector('#tab-current-project').classList.add('active');
      await renderer.renderFiles();
      renderer.setupEventListeners();
      assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
      assert.equal(elements['existing-assets-modal-title'].textContent, '2 existing assets found');
      assert.equal(elements['existing-assets-modal-list'].children.length, 2);
      assert.equal(elements['existing-assets-modal-count'].textContent,
        `${skippedCount} of these assets currently excluded. This choice applies to all existing assets in the project.`);
      await elements[`btn-${decision}-existing-assets`].listeners.click[0]();
      assert.deepEqual(decisions, [[project.id, decision, syntheticPopulationKey(project.id)]]);
      assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
      assert.deepEqual(Array.from(vm.runInContext('state.projects[0].excludedAssetKeys', renderer)), saved.excludedAssetKeys);
    }
  }
});

test('renderer restores the attempted Existing Assets choice after either save failure and retries it', async () => {
  for (const decision of ['skip', 'include']) {
    for (const failure of ['result', 'throw']) {
      const { document, elements } = createInteractiveRendererDom();
      const project = {
        id: `decision-failure-${decision}-${failure}`, status: 'watching',
        files: [{ name: 'Existing.png', path: '/synthetic/Existing.png', assetOrigin: 'existing', projectRole: 'asset' }],
        pendingFiles: [], excludedAssetKeys: [],
        assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
      };
      const saved = { ...project, assetBaseline: { ...project.assetBaseline, status: decision === 'skip' ? 'skipped' : 'included', decision } };
      const decisions = [];
      const renderer = loadRendererHelpers(document, { crate: {
        setExistingAssetsDecision: async (id, attempted) => {
          decisions.push([id, attempted]);
          if (decisions.length === 1) {
            if (failure === 'throw') throw new Error('synthetic save failure');
            return { success: false, error: 'write_failed' };
          }
          return { success: true, project: saved };
        },
        getProjects: async () => [saved],
      } });
      renderer.testProject = project;
      vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
      await renderer.showExistingAssetsDecisionModal(project);
      renderer.setupEventListeners();
      const attemptedButton = elements[`btn-${decision}-existing-assets`];
      attemptedButton.focus();
      await attemptedButton.listeners.click[0]();
      assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
      assert.equal(elements['btn-skip-existing-assets'].disabled, false);
      assert.equal(elements['btn-include-existing-assets'].disabled, false);
      assert.equal(document.activeElement, attemptedButton);
      assert.equal(elements['app-sidebar'].inert, true);
      assert.equal(elements['app-main'].inert, true);
      // Activate the focused control again, as a keyboard retry would.
      await document.activeElement.listeners.click[0]();
      assert.deepEqual(decisions, [[project.id, decision], [project.id, decision]]);
      assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
    }
  }
});

test('renderer closes a stale Existing Assets decision when the selected project no longer requires it', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  const decisionProject = {
    id: 'decision-project',
    files: [
      { name: 'Existing.png', path: '/synthetic/Existing.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const readyProject = {
    id: 'ready-project',
    files: [],
    pendingFiles: [],
    assetBaseline: { status: 'empty', decision: null, establishedAt: 2 },
  };

  renderer.testProject = decisionProject;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  await renderer.syncExistingAssetsDecisionModal(decisionProject);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);

  await renderer.syncExistingAssetsDecisionModal(readyProject);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
});

test('renderer persists Skip Existing and hides excluded assets without removing the project source', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const source = { name: 'Existing Project.ai', path: '/synthetic/Existing Project.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' };
  const existing = { name: 'Existing Linked.png', path: '/synthetic/Existing Linked.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' };
  const project = {
    id: 'skip-existing-assets-project',
    name: 'Skip Existing Assets',
    type: 'branding',
    status: 'watching',
    files: [source, existing],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const updatedProject = {
    ...project,
    excludedAssetKeys: [existing.path],
    assetBaseline: { ...project.assetBaseline, status: 'skipped', decision: 'skip' },
  };
  const decisions = [];
  const renderer = loadRendererHelpers(document, { crate: {
    setExistingAssetsDecision: async (...args) => {
      decisions.push(args);
      return { success: true, project: updatedProject };
    },
    getProjects: async () => [updatedProject],
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
  `, renderer);
  document.querySelector('#tab-current-project').classList.add('active');
  elements['btn-package'].focus();
  await renderer.renderFiles();

  await renderer.submitExistingAssetsDecision('skip');

  assert.deepEqual(decisions, [[project.id, 'skip', syntheticPopulationKey(project.id)]]);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(document.activeElement, elements['btn-package']);
  assert.equal(elements['project-file-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['project-file-list'].children[0]).includes('Existing Project.ai'), true);
  assert.equal(elements['existing-assets-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['existing-assets-list'].children[0]).includes('Existing Linked.png'), true);
  assert.equal(elements['existing-assets-list'].children[0].className.includes('is-excluded'), true);
});

test('Current Project separates protected sources, Existing Assets, and Added While Working without routine Add or Skip controls', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'visual-workspace-groups',
    files: [
      { name: 'Workspace.ai', path: '/synthetic/Workspace.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Existing.png', path: '/synthetic/Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' },
      { name: 'Added.png', path: '/synthetic/Added.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project);

  assert.equal(elements['project-file-list'].children.length, 1);
  assert.equal(elements['existing-assets-list'].children.length, 1);
  assert.equal(elements['added-assets-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Ready'), true);
  assert.equal(getElementTreeText(elements['existing-assets-list']).includes('Existing.png'), true);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('Added.png'), true);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('+ Add'), false);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('Skip'), false);
  const sourceButtons = elements['project-file-list'].children[0].children.filter(child => child.tagName === 'BUTTON');
  assert.equal(sourceButtons.length, 0);
  const removeButton = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
  // Included assets offer only the square [x]: drawn in CSS, no text, no hover title.
  assert.equal(getElementTreeText(removeButton).trim(), '');
  assert.equal(removeButton.dataset.rowAction, 'exclude');
  assert.equal(removeButton.title, undefined);
  assert.equal(removeButton.getAttribute('aria-label'), 'Exclude Added.png');
});

test('Review Assets renders the accepted source card and omits scoped stale pending rows', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const persistedProject = {
    id: 'resumed-illustrator-project',
    name: 'Resumed Illustrator Project',
    type: 'branding',
    status: 'watching',
    files: [{
      name: 'Accepted_Native_Illustrator.ai',
      ext: '.ai',
      assetOrigin: 'added',
      projectRole: 'source',
      protectedSource: true,
      visualIdentity: 'accepted-source-identity',
      visualRevision: 'accepted-source-revision',
    }],
    pendingFiles: [{
      name: 'Stale_Prior_Activation.ai',
      path: '/synthetic/Stale_Prior_Activation.ai',
      ext: '.ai',
      captureSessionId: 'stale-prior-activation',
      captureState: 'needs-save',
      projectId: 'resumed-illustrator-project',
    }],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const project = { ...persistedProject, pendingFiles: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      getProjects: async () => [project],
      getAssetWorkspace: async projectId => ({
        projectId,
        files: project.files,
        pendingFiles: [],
      }),
    },
  });
  assert.equal(persistedProject.pendingFiles.length, 1);
  assert.deepEqual(project.pendingFiles, []);
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.assetReviewOpen = true;
  `, renderer);

  await renderer.renderFiles();

  assert.equal(elements['project-file-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Accepted_Native_Illustrator.ai'), true);
  assert.equal(elements['working-assets-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['working-assets-list']).includes('Accepted_Native_Illustrator.ai'), true);
  assert.equal(getElementTreeText(elements['working-assets-list']).includes('Ready'), true);
  assert.equal(elements['pending-file-list'].children.length, 0);
  assert.equal(elements['pending-section'].classList.contains('hidden'), true);
  assert.equal(elements['asset-review-workspace'].classList.contains('hidden'), false);
});

test('Review Assets retains the admitted Ready source across Pause and Resume without cross-project or duplicate rows', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const source = {
    path: '/synthetic/Accepted_Native_Illustrator.ai',
    name: 'Accepted_Native_Illustrator.ai',
    ext: '.ai',
    appFamily: 'illustrator',
    assetOrigin: 'added',
    projectRole: 'source',
    protectedSource: true,
    visualIdentity: 'accepted-native-illustrator',
    visualRevision: 'accepted-native-illustrator-r1',
  };
  const unrelated = {
    path: '/synthetic/Other_Project.ai',
    name: 'Other_Project.ai',
    ext: '.ai',
    appFamily: 'illustrator',
    assetOrigin: 'added',
    projectRole: 'source',
    protectedSource: true,
    visualIdentity: 'other-project-source',
    visualRevision: 'other-project-source-r1',
  };
  const stale = {
    path: '/synthetic/Stale_Prior_Activation.ai',
    name: 'Stale_Prior_Activation.ai',
    ext: '.ai',
    captureState: 'needs-save',
    visualIdentity: 'stale-prior-activation',
    visualRevision: 'stale-prior-activation-r1',
  };
  const added = Array.from({ length: 263 }, (_, index) => ({
    path: `/synthetic/Asset_${String(index).padStart(3, '0')}.png`,
    name: `Asset_${String(index).padStart(3, '0')}.png`,
    ext: '.png',
    assetOrigin: 'added',
    projectRole: 'asset',
    visualIdentity: `asset-${index}`,
    visualRevision: `asset-${index}-r1`,
  }));
  const projectId = 'selected-review-project';
  let status = 'watching';
  const excludedAssetKeys = [added[17].path];
  const projectFor = () => ({
    id: projectId,
    name: 'Selected Review Project',
    status,
    files: [source, ...added],
    // The main-process scoped project has already removed stale pending rows;
    // the raw stale fixture is retained above only to make that boundary explicit.
    pendingFiles: [],
    excludedAssetKeys,
  });
  const renderer = loadRendererHelpers(document, {
    crate: {
      getProjects: async () => [projectFor(), { id: 'other-project', files: [unrelated], pendingFiles: [] }],
      getAssetWorkspace: async requestedProjectId => requestedProjectId === projectId
        ? { projectId, files: [source, ...added].map(file => ({
          ...file,
          excluded: excludedAssetKeys.includes(file.path),
        })), pendingFiles: [] }
        : { projectId: requestedProjectId, files: [unrelated], pendingFiles: [] },
    },
  });
  renderer.testProject = projectFor();
  vm.runInContext(`
    state.projects = [testProject, { id: 'other-project', files: [], pendingFiles: [] }];
    state.selectedProjectId = '${projectId}';
    state.assetReviewOpen = true;
  `, renderer);

  const snapshot = () => ({
    workingRows: elements['working-assets-list'].children.filter(row => !row.classList.contains('filtered-out')),
    workingText: getElementTreeText(elements['working-assets-list']),
    workingLogicalCount: vm.runInContext('state.assetReviewLogicalItems.working.length', renderer),
    addedLogicalCount: vm.runInContext('state.assetReviewLogicalItems.added.length', renderer),
    addedMountedCount: elements['added-assets-list'].children.length,
    addedSetSize: new Set(elements['added-assets-list'].children.map(row => row.dataset.renderKey)).size,
    excludedLogicalCount: vm.runInContext('state.assetReviewLogicalItems.added.filter(file => file.excluded === true).length', renderer),
    pendingText: getElementTreeText(elements['pending-file-list']),
    reviewProjectId: vm.runInContext('state.assetReviewProjectId', renderer),
  });

  await renderer.renderFiles();
  const beforePause = snapshot();
  assert.equal(beforePause.workingRows.length, 1);
  assert.equal(beforePause.workingText.includes(source.name), true);
  assert.equal(beforePause.workingText.includes('Ready'), true);
  assert.equal(beforePause.workingText.includes(unrelated.name), false);
  assert.equal(beforePause.workingText.includes(stale.name), false);
  assert.equal(beforePause.workingLogicalCount, 1);
  assert.equal(beforePause.addedLogicalCount, 263);
  assert.ok(beforePause.addedMountedCount <= 36);
  assert.equal(beforePause.addedSetSize, beforePause.addedMountedCount);
  assert.equal(beforePause.excludedLogicalCount, 1);
  assert.equal(beforePause.pendingText.includes(stale.name), false);
  assert.equal(beforePause.reviewProjectId, projectId);
  const workingRow = elements['working-assets-list'].children[0];

  status = 'paused';
  await renderer.renderFiles();
  const whilePaused = snapshot();
  assert.equal(whilePaused.workingRows.length, 1);
  assert.equal(whilePaused.workingText.includes(source.name), true);

  status = 'watching';
  await renderer.renderFiles();
  const afterResume = snapshot();
  assert.equal(afterResume.workingRows.length, 1);
  assert.equal(elements['working-assets-list'].children[0], workingRow);
  assert.equal(afterResume.workingText.includes(source.name), true);
  assert.equal(afterResume.workingText.includes(unrelated.name), false);
  assert.equal(afterResume.workingText.includes(stale.name), false);
  assert.equal(afterResume.workingLogicalCount, 1);
  assert.equal(afterResume.addedLogicalCount, 263);
  assert.ok(afterResume.addedMountedCount <= 36);
  assert.equal(afterResume.addedSetSize, afterResume.addedMountedCount);
  assert.equal(afterResume.reviewProjectId, projectId);

  vm.runInContext("state.assetReviewFilter = 'added';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(elements['working-assets-list'].children[0].classList.contains('filtered-out'), true);
  assert.equal(elements['added-assets-list'].children.length <= 36, true);
});

test('Current Project dashboard uses Working Files and privacy-safe mixed-app origin labels', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'mixed-app-dashboard',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ status: 'tracked' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [
    {
      name: 'Brand-System.ai', ext: '.ai', appFamily: 'illustrator', projectRole: 'source',
      protectedSource: true, assetOrigin: 'added', visualIdentity: 'source', visualRevision: 'source-r1',
    },
    {
      name: 'campaign-hero.jpg', ext: '.jpg', appFamily: 'illustrator', sourceName: 'Brand-System.ai',
      projectRole: 'asset', assetOrigin: 'existing', visualIdentity: 'existing', visualRevision: 'existing-r1',
    },
    {
      name: 'slide-image.png', ext: '.png', appFamily: 'powerpoint', sourceName: 'Launch-Deck.pptx',
      projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'added', visualRevision: 'added-r1',
    },
    {
      name: 'Petra Logo.png', ext: '.png', appFamily: 'figma', sourceName: 'Petra Logo',
      projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'figma', visualRevision: 'figma-r1',
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.testWorkspace = { projectId: project.id, files, pendingFiles: [] };
  vm.runInContext('state.assetWorkspace = testWorkspace;', renderer);

  renderer.renderAssetWorkspace(project, {}, files);

  assert.equal(elements['metric-existing-count'].textContent, '1');
  assert.equal(elements['metric-added-count'].textContent, '2');
  assert.equal(elements['metric-missing-count'].textContent, '0');
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Brand-System.ai'), true);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Illustrator'), true);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Petra Logo'), true);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Figma · Current Page'), true);
  assert.equal(elements['project-file-list'].children.length, 2);
  // This fixture omits authoritative selection semantics; rows alone cannot prove readiness.
  assert.equal(elements['asset-review-footer-summary'].textContent, 'Package selection and verification unavailable');
  assert.equal(getElementTreeText(elements['existing-assets-list']).includes('Illustrator · Brand-System.ai'), true);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('PowerPoint · Launch-Deck.pptx'), true);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('Figma · Current Page'), true);
  assert.equal(getElementTreeText(elements['asset-origin-list']).includes('Illustrator'), true);
  assert.equal(getElementTreeText(elements['asset-origin-list']).includes('PowerPoint'), true);
  assert.equal(getElementTreeText(elements['asset-origin-list']).includes('Figma'), true);
  assert.equal(getElementTreeText(elements['asset-origin-list']).includes('/synthetic/'), false);
  const recentText = getElementTreeText(elements['recent-assets-list']);
  assert.equal(recentText.includes('Illustrator · Brand-System.ai'), true);
  assert.equal(recentText.includes('PowerPoint · Launch-Deck.pptx'), true);
  assert.equal(recentText.includes('Figma · Current Page'), true);
});

test('generic presentation assets preserve Keynote and PowerPoint source application labels', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'presentation-source-labels',
    name: 'Presentation Source Labels',
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [
    {
      name: 'keynote-image.png', ext: '.png', appFamily: 'presentation', sourceName: 'Launch.key',
      projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'keynote', visualRevision: 'keynote-r1',
    },
    {
      name: 'powerpoint-image.png', ext: '.png', appFamily: 'presentation', sourceName: 'Pitch.pptx',
      projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'powerpoint', visualRevision: 'powerpoint-r1',
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  const workspaceText = getElementTreeText(elements['added-assets-list']);
  assert.equal(workspaceText.includes('Keynote · Launch.key'), true);
  assert.equal(workspaceText.includes('PowerPoint · Pitch.pptx'), true);
  assert.equal(workspaceText.includes('PowerPoint · Launch.key'), false);

  renderer.renderPackageReview(project, {
    projectId: project.id,
    token: '00000000-0000-4000-8000-000000000305',
    materializable: true,
    files,
  });

  const reviewText = getElementTreeText(elements['modal-file-list']);
  const appText = getElementTreeText(elements['package-review-apps']);
  assert.equal(reviewText.includes('Keynote · Launch.key'), true);
  assert.equal(reviewText.includes('PowerPoint · Pitch.pptx'), true);
  assert.equal(reviewText.includes('PowerPoint · Launch.key'), false);
  assert.equal(appText.includes('Keynote'), true);
  assert.equal(appText.includes('PowerPoint'), true);
});

test('unknown generic assets omit the generic origin marker while retaining meaningful source context', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'generic-origin-cleanup', files: [], pendingFiles: [], excludedAssetKeys: [] };
  const renderer = loadRendererHelpers(document, { crate: {} });
  const generic = {
    name: 'standalone.png', ext: '.png', projectRole: 'asset', assetOrigin: 'added',
    visualIdentity: 'generic', visualRevision: 'generic-r1',
  };
  const genericWithContext = {
    ...generic, name: 'linked.png', sourceName: 'Brand-System.ai', visualIdentity: 'generic-context',
  };
  const illustrator = {
    ...generic, name: 'illustrator-linked.png', appFamily: 'illustrator', sourceName: 'Brand-System.ai',
    visualIdentity: 'illustrator',
  };

  assert.equal(renderer.createAppOriginLabel(generic, project), null);
  const genericRowText = getElementTreeText(renderer.createAssetFileRow(project, generic, { loadVisual: false }));
  assert.equal(genericRowText.includes('File'), false);
  assert.equal(genericRowText.includes('•'), false);

  const contextLabel = renderer.createAppOriginLabel(genericWithContext, project);
  assert.ok(contextLabel);
  assert.equal(getElementTreeText(contextLabel).trim(), 'Brand-System.ai');
  assert.equal(getElementTreeText(contextLabel).includes('File'), false);
  assert.equal(getElementTreeText(contextLabel).includes('•'), false);

  renderer.renderAssetWorkspace(project, {}, [generic, genericWithContext]);
  const originText = getElementTreeText(elements['asset-origin-list']);
  assert.equal(originText.includes('File'), false);
  assert.equal(originText.includes('•'), false);

  const knownLabel = renderer.createAppOriginLabel(illustrator, project);
  assert.ok(knownLabel);
  assert.equal(getElementTreeText(knownLabel).includes('Illustrator · Brand-System.ai'), true);
});

test('Current Project review alert announces pending count from raw entries and main-shaped rows', () => {
  const { document, elements } = createInteractiveRendererDom();
  const raw = index => ({name: `Pending-${index}.pptx`, ext: '.pptx', captureState: 'observed'});
  const project = {id:'linking-copy',files:[],pendingFiles:[raw(1)],excludedAssetKeys:[]};
  const renderer = loadRendererHelpers(document, {crate:{}});
  renderer.testWorkspace = {projectId:project.id,files:[],pendingFiles:[{name:'Pending-1.pptx',ext:'.pptx',sourceIndex:0,visualIdentity:'one'}]};
  vm.runInContext('state.assetWorkspace=testWorkspace', renderer);
  renderer.renderAssetWorkspace(project,{},[]);
  assert.equal(elements['project-review-eyebrow'].textContent,'1 file needs review');
  assert.match(elements['project-review-detail'].textContent,/Opened.*Pending/);
  project.pendingFiles.push(raw(2));
  renderer.testWorkspace.pendingFiles.push({name:'Pending-2.pptx',ext:'.pptx',sourceIndex:1,visualIdentity:'two'});
  renderer.renderAssetWorkspace(project,{},[]);
  assert.equal(elements['project-review-eyebrow'].textContent,'2 files need review');
  assert.match(elements['project-linking-alert'].textContent,/1 more/);
});

test('Figma Working File and asset labels reflect Entire File scope without fabricating a local source file', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'figma-entire-file-dashboard',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ status: 'tracked' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [{
    name: 'Entire_File_Asset.png', ext: '.png', appFamily: 'figma', sourceName: 'Petra Logo',
    projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'figma-entire', visualRevision: 'figma-entire-r1',
  }];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  const workingFilesText = getElementTreeText(elements['project-file-list']);
  assert.equal(workingFilesText.includes('Petra Logo'), true);
  assert.equal(workingFilesText.includes('Figma · Entire File'), true);
  assert.equal(workingFilesText.includes('.fig'), false);
  assert.equal(getElementTreeText(elements['added-assets-list']).includes('Figma · Entire File'), true);
});

test('same-named local and Figma Working Files remain distinct with written application context', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'same-name-mixed-working-files',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ status: 'tracked' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [
    {
      name: 'Shared Campaign', ext: '.ai', appFamily: 'illustrator', projectRole: 'source',
      protectedSource: true, assetOrigin: 'added', visualIdentity: 'local-source', visualRevision: 'local-r1',
    },
    {
      name: 'Shared_Campaign_Asset.png', ext: '.png', appFamily: 'figma', sourceName: 'Shared Campaign',
      projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'figma-asset', visualRevision: 'figma-r1',
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  assert.equal(elements['project-file-list'].children.length, 2);
  const workingFilesText = getElementTreeText(elements['project-file-list']);
  assert.equal(workingFilesText.includes('Illustrator'), true);
  assert.equal(workingFilesText.includes('Figma · Current Page'), true);
  assert.equal((workingFilesText.match(/Shared Campaign/g) || []).length, 2);
});

test('Review Assets switches from the dashboard without changing inclusion state', () => {
  const { document, elements, assetFilters } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.openAssetReviewWorkspace();
  assert.equal(elements['project-dashboard'].classList.contains('hidden'), true);
  assert.equal(elements['asset-review-workspace'].classList.contains('hidden'), false);
  assert.equal(elements['asset-review-heading'].focused, true);
  assert.equal(assetFilters[0].getAttribute('aria-pressed'), 'true');
  assert.equal(vm.runInContext('state.assetReviewOpen', renderer), true);

  vm.runInContext("state.assetReviewFilter = 'added';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(assetFilters[0].getAttribute('aria-pressed'), 'false');
  assert.equal(assetFilters[3].getAttribute('aria-pressed'), 'true');

  renderer.closeAssetReviewWorkspace();
  assert.equal(elements['project-dashboard'].classList.contains('hidden'), false);
  assert.equal(elements['asset-review-workspace'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.assetReviewOpen', renderer), false);
});

test('Review Assets has one action in the review card and stays usable with zero pending assets', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const metric = html.slice(html.indexOf('<section class="project-review-entry"'), html.indexOf('<div class="asset-metric-grid"'));
  assert.equal((html.match(/id="btn-review-assets"/g) || []).length, 1);
  assert.match(metric, /<button[^>]*id="btn-review-assets"[^>]*>Review Assets<\/button>/);
  assert.doesNotMatch(metric, /disabled|role="button"|tabindex="[1-9]/);
  const { document, elements, assetFilters } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  document.querySelector('#metric-missing-count').textContent = '0';
  vm.runInContext("state.assetReviewFilter = 'excluded'; state.assetReviewQuery = 'logo'; setupEventListeners();", renderer);
  const opener = document.querySelector('#btn-review-assets');
  opener.click();
  assert.equal(document.activeElement, elements['asset-review-heading']);
  assert.equal(vm.runInContext('state.assetReviewFilter', renderer), 'excluded');
  assert.equal(vm.runInContext('state.assetReviewQuery', renderer), 'logo');
  assert.equal(assetFilters[4].getAttribute('aria-pressed'), 'true');
  document.querySelector('#btn-review-assets-continue').click();
  assert.equal(document.activeElement, opener);
  assert.equal(elements['project-dashboard'].classList.contains('hidden'), false);
});

test('Review Assets search filters Needs Review rows and hides an empty pending section', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  const pendingList = document.querySelector('#pending-file-list');
  const pendingSection = document.querySelector('#pending-section');
  const matching = createElementStub();
  matching.dataset.assetSearch = 'campaign-font.otf otf illustrator brand-system.ai';
  const other = createElementStub();
  other.dataset.assetSearch = 'missing-photo.png png photoshop product-mockup.psd';
  pendingList.appendChild(matching);
  pendingList.appendChild(other);

  vm.runInContext("state.assetReviewFilter = 'all'; state.assetReviewQuery = 'campaign-font';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(matching.classList.contains('filtered-out'), false);
  assert.equal(other.classList.contains('filtered-out'), true);
  assert.equal(pendingSection.classList.contains('filtered-out'), false);

  vm.runInContext("state.assetReviewQuery = 'does-not-match';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(matching.classList.contains('filtered-out'), true);
  assert.equal(other.classList.contains('filtered-out'), true);
  assert.equal(pendingSection.classList.contains('filtered-out'), true);
});

test('Existing Assets batch controls use the persisted cohort decision IPC and preserve excluded rows', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const existing = { name: 'Existing.png', path: '/synthetic/Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' };
  const project = {
    id: 'visual-workspace-batch',
    files: [
      { name: 'Workspace.ai', path: '/synthetic/Workspace.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      existing,
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const skippedProject = {
    ...project,
    excludedAssetKeys: [existing.path],
    assetBaseline: { status: 'skipped', decision: 'skip' },
  };
  const decisions = [];
  const renderer = loadRendererHelpers(document, { crate: {
    setExistingAssetsDecision: async (...args) => {
      decisions.push(args);
      return { success: true, project: skippedProject };
    },
    getProjects: async () => [skippedProject],
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);

  await renderer.ensureProjectAssetWorkspace(project);

  assert.equal(await renderer.submitExistingAssetsBatchDecision('skip'), true);

  assert.deepEqual(decisions, [[project.id, 'skip']]);
  assert.equal(elements['existing-assets-list'].children.length, 1);
  assert.equal(elements['existing-assets-list'].children[0].className.includes('is-excluded'), true);
  assert.equal(elements['btn-include-all-existing'].disabled, false);
  assert.equal(elements['btn-skip-all-existing'].disabled, true);
});

test('Needs Review items all use the individual Include contract through one bulk action', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'pending-batch-add' });
  assert.equal(fixture.elements['btn-include-all-existing'].textContent, 'Include All (4)');
  assert.equal(fixture.elements['btn-include-all-existing'].disabled, false);
  assert.equal(fixture.elements['pending-file-list'].children.length, 4);

  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('include'), true);

  assert.equal(fixture.calls.length, 4);
  assert.equal(fixture.calls.every(call => call.action === 'acceptPending'), true);
  assert.deepEqual(fixture.getPersisted().pendingFiles, []);
  assert.equal(fixture.getPersisted().files.length, 5);
  assert.equal(fixture.elements['filter-count-missing'].textContent, '0');
  assert.equal(fixture.elements['filter-count-added'].textContent, '4');
  assert.equal(fixture.elements['asset-review-footer-summary'].textContent, 'Package selection and verification unavailable');
  assert.equal(fixture.elements['pending-section'].classList.contains('hidden'), true);
  assert.equal(fixture.elements['asset-review-workspace'].classList.contains('hidden'), false);
  assert.equal(fixture.document.querySelector('#btn-review-assets-continue').disabled, false);
});

test('Needs Review items all use the individual Exclude contract through one bulk action', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'pending-batch-skip' });
  assert.equal(fixture.elements['btn-skip-all-existing'].textContent, 'Exclude All (4)');
  assert.equal(fixture.elements['btn-skip-all-existing'].disabled, false);

  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('skip'), true);

  assert.equal(fixture.calls.length, 4);
  assert.equal(fixture.calls.every(call => call.action === 'rejectPending'), true);
  assert.deepEqual(fixture.getPersisted().pendingFiles, []);
  assert.deepEqual(fixture.getPersisted().files.map(file => file.name), ['Working.ai']);
  assert.equal(fixture.getPersisted().excludedAssetKeys.length, 4);
  assert.equal(fixture.elements['filter-count-all'].textContent, '0');
  assert.equal(fixture.elements['filter-count-missing'].textContent, '0');
  assert.equal(fixture.elements['asset-review-footer-summary'].textContent, 'Package selection and verification unavailable');
  assert.equal(fixture.elements['pending-section'].classList.contains('hidden'), true);
});

test('Needs Review bulk Add leaves ineligible candidates unchanged and reports a partial result', async () => {
  const project = createPendingBatchProject('pending-batch-mixed');
  const allowedPaths = project.pendingFiles.slice(0, 3).map(file => file.path);
  const fixture = await loadPendingBatchFixture({ project, allowedPaths });

  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('include'), true);

  assert.equal(fixture.calls.length, 4);
  assert.equal(fixture.calls.every(call => call.action === 'acceptPending'), true);
  assert.equal(fixture.getPersisted().files.length, 4);
  assert.deepEqual(fixture.getPersisted().pendingFiles.map(file => file.path), [project.pendingFiles[3].path]);
  assert.equal(fixture.elements['filter-count-missing'].textContent, '1');
  assert.equal(fixture.elements['asset-review-footer-summary'].textContent, 'Package selection and verification unavailable · 1 needs review');
  assert.equal(fixture.elements['btn-include-all-existing'].disabled, false);
});

for (const decision of ['include', 'skip']) {
  test(`Needs Review bulk ${decision} asks main for the whole list first and goes row by row when main declines`, async () => {
    const label = decision === 'include' ? 'included' : 'excluded';
    for (const [reply, rowCalls] of [[() => true, 0], [() => false, 4], [() => { throw new Error('synthetic save failure'); }, 4]]) {
      const fixture = await loadPendingBatchFixture({ id: `pending-batch-list-${decision}` });
      const targets = fixture.project.pendingFiles.map(file => file.path);
      const lists = [], toasts = [];
      fixture.renderer.showToast = message => toasts.push(message);
      fixture.renderer.window.crate.decidePlainPending = async (projectId, kind, list) => {
        lists.push([projectId, kind, [...list]]);
        return reply();
      };
      assert.equal(await fixture.renderer.submitAssetReviewBatchDecision(decision), true);
      assert.deepEqual(lists, [[fixture.project.id, decision, targets]]);
      assert.equal(fixture.calls.length, rowCalls);
      assert.deepEqual(toasts, [`4 assets ${label}`]);
    }
  });
}

test('Needs Review bulk decisions exclude Needs Save and Opened items while preserving mixed state', async () => {
  const addProject = createPendingBatchProject('pending-batch-mixed-states-add');
  addProject.pendingFiles[2].captureState = 'needs-save';
  addProject.pendingFiles[3].captureState = 'observed';
  const addFixture = await loadPendingBatchFixture({ project: addProject });

  assert.equal(await addFixture.renderer.submitAssetReviewBatchDecision('include'), true);
  assert.deepEqual(addFixture.calls.map(call => call.target), [
    addProject.pendingFiles[0].path,
    addProject.pendingFiles[1].path,
  ]);
  assert.deepEqual(addFixture.getPersisted().pendingFiles.map(file => file.name), [
    'Needs_3.png',
    'Needs_4.png',
  ]);
  assert.deepEqual(addFixture.getPersisted().pendingFiles.map(file => file.captureState), ['needs-save', 'observed']);
  assert.equal(addFixture.elements['filter-count-added'].textContent, '2');
  assert.equal(addFixture.elements['filter-count-missing'].textContent, '2');
  assert.equal(addFixture.elements['btn-include-all-existing'].textContent, 'Include All (0)');
  assert.equal(addFixture.elements['btn-include-all-existing'].disabled, true);
  assert.equal(addFixture.elements['btn-skip-all-existing'].disabled, true);
  // With no "Include or Exclude" rows left, both batch buttons are hidden.
  assert.equal(addFixture.elements['btn-include-all-existing'].classList.contains('hidden'), true);
  assert.equal(addFixture.elements['btn-skip-all-existing'].classList.contains('hidden'), true);
  assert.deepEqual(
    Array.from(addFixture.elements['pending-file-list'].children).map(row => (
      row.children.find(child => child.className === 'pending-state-badge').textContent
    )),
    ['Needs Save', 'Opened'],
  );

  const skipProject = createPendingBatchProject('pending-batch-mixed-states-skip');
  skipProject.pendingFiles[2].captureState = 'needs-save';
  skipProject.pendingFiles[3].captureState = 'observed';
  const skipFixture = await loadPendingBatchFixture({ project: skipProject });

  assert.equal(await skipFixture.renderer.submitAssetReviewBatchDecision('skip'), true);
  assert.deepEqual(skipFixture.calls.map(call => call.target), [
    skipProject.pendingFiles[0].path,
    skipProject.pendingFiles[1].path,
  ]);
  assert.deepEqual(skipFixture.getPersisted().pendingFiles.map(file => file.name), [
    'Needs_3.png',
    'Needs_4.png',
  ]);
  assert.deepEqual(skipFixture.getPersisted().pendingFiles.map(file => file.captureState), ['needs-save', 'observed']);
  assert.equal(skipFixture.getPersisted().excludedAssetKeys.length, 2);
  assert.equal(skipFixture.elements['filter-count-missing'].textContent, '2');
  assert.equal(skipFixture.elements['btn-skip-all-existing'].disabled, true);
});

test('duplicate pending names bind bulk actions by stable identity or original source index', async () => {
  for (const omitPresentationIdentity of [false, true]) {
    for (const reviewFirst of [false, true]) {
      for (const decision of ['include', 'skip']) {
        const project = createPendingBatchProject(
          `pending-batch-duplicate-${omitPresentationIdentity}-${reviewFirst}-${decision}`,
        );
        const needsSave = {
          ...project.pendingFiles[0],
          path: '/synthetic/duplicate-needs-save.png',
          name: 'Same Name.png',
          captureState: 'needs-save',
        };
        const needsReview = {
          ...project.pendingFiles[1],
          path: '/synthetic/duplicate-needs-review.png',
          name: 'Same Name.png',
          captureState: 'pending',
        };
        project.pendingFiles = reviewFirst
          ? [needsReview, needsSave]
          : [needsSave, needsReview];
        const fixture = await loadPendingBatchFixture({
          project,
          omitPresentationIdentity,
        });

        assert.equal(fixture.elements['btn-include-all-existing'].disabled, false);
        assert.equal(fixture.elements['btn-skip-all-existing'].disabled, false);
        assert.deepEqual(
          Array.from(fixture.elements['pending-file-list'].children).map(row => (
            row.children.find(child => child.className === 'pending-state-badge').textContent
          )),
          reviewFirst ? ['Include or Exclude', 'Needs Save'] : ['Needs Save', 'Include or Exclude'],
        );

        assert.equal(await fixture.renderer.submitAssetReviewBatchDecision(decision), true);
        assert.deepEqual(fixture.calls.map(call => call.target), [needsReview.path]);
        assert.deepEqual(fixture.getPersisted().pendingFiles.map(file => file.path), [needsSave.path]);
        assert.equal(fixture.getPersisted().pendingFiles[0].captureState, 'needs-save');
        assert.equal(fixture.elements['filter-count-missing'].textContent, '1');
        assert.equal(fixture.elements['filter-count-all'].textContent, decision === 'include' ? '2' : '1');
        assert.equal(fixture.elements['filter-count-added'].textContent, decision === 'include' ? '1' : '0');
        const expectedSummary = 'Package selection and verification unavailable · 1 needs review';
        assert.equal(fixture.elements['asset-review-footer-summary'].textContent, expectedSummary);
        assert.equal(fixture.document.querySelector('#btn-review-assets-continue').disabled, false);
        assert.equal(fixture.elements['btn-include-all-existing'].disabled, true);
        assert.equal(fixture.elements['btn-skip-all-existing'].disabled, true);
        assert.equal(fixture.elements['asset-review-search'].value, '');
        if (decision === 'include') {
          assert.equal(fixture.getPersisted().files.some(file => file.path === needsReview.path), true);
        } else {
          assert.deepEqual(fixture.getPersisted().excludedAssetKeys, [needsReview.path]);
        }
      }
    }
  }
});

test('Needs Review bulk actions accept identity-only targets for Add and Skip', async () => {
  const addProject = createPendingBatchProject('pending-batch-identity-add');
  addProject.pendingFiles = [{
    name: 'Identity Add.png',
    ext: '.png',
    fileId: 'identity-only-add',
    captureState: 'pending',
  }, {
    name: 'Identity Add Unchanged.png',
    ext: '.png',
    fileId: 'identity-only-add-unchanged',
    captureState: 'pending',
  }];
  const addFixture = await loadPendingBatchFixture({
    project: addProject,
    allowedPaths: ['identity-only-add'],
  });

  assert.equal(addFixture.elements['btn-include-all-existing'].disabled, false);
  assert.equal(await addFixture.renderer.submitAssetReviewBatchDecision('include'), true);
  assert.deepEqual(addFixture.calls.map(call => call.target), [
    'identity-only-add',
    'identity-only-add-unchanged',
  ]);
  assert.deepEqual(addFixture.getPersisted().pendingFiles.map(file => file.fileId), ['identity-only-add-unchanged']);

  const skipProject = createPendingBatchProject('pending-batch-identity-skip');
  skipProject.pendingFiles = [{
    name: 'Identity Skip.png',
    ext: '.png',
    fileId: 'identity-only-skip',
    captureState: 'pending',
  }, {
    name: 'Identity Skip Unchanged.png',
    ext: '.png',
    fileId: 'identity-only-skip-unchanged',
    captureState: 'pending',
  }];
  const skipFixture = await loadPendingBatchFixture({
    project: skipProject,
    allowedPaths: ['identity-only-skip'],
  });

  assert.equal(skipFixture.elements['btn-skip-all-existing'].disabled, false);
  assert.equal(await skipFixture.renderer.submitAssetReviewBatchDecision('skip'), true);
  assert.deepEqual(skipFixture.calls.map(call => call.target), [
    'identity-only-skip',
    'identity-only-skip-unchanged',
  ]);
  assert.deepEqual(skipFixture.getPersisted().pendingFiles.map(file => file.fileId), ['identity-only-skip-unchanged']);
  assert.deepEqual(skipFixture.getPersisted().excludedAssetKeys, ['identity-only-skip']);
});

test('Needs Review bulk actions are hidden and disabled when only Needs Save and Opened items remain', async () => {
  const project = createPendingBatchProject('pending-batch-no-review');
  project.pendingFiles[0].captureState = 'needs-save';
  project.pendingFiles[1].captureState = 'observed';
  project.pendingFiles = project.pendingFiles.slice(0, 2);
  const fixture = await loadPendingBatchFixture({ project });

  assert.equal(fixture.elements['btn-include-all-existing'].textContent, 'Include All (0)');
  assert.equal(fixture.elements['btn-skip-all-existing'].textContent, 'Exclude All (0)');
  assert.equal(fixture.elements['btn-include-all-existing'].classList.contains('hidden'), true);
  assert.equal(fixture.elements['btn-skip-all-existing'].classList.contains('hidden'), true);
  assert.equal(fixture.elements['btn-include-all-existing'].disabled, true);
  assert.equal(fixture.elements['btn-skip-all-existing'].disabled, true);
  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('include'), false);
  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('skip'), false);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.getPersisted().pendingFiles.map(file => file.captureState), ['needs-save', 'observed']);
});

test('Needs Review bulk actions suppress rapid repeated activation and preserve current review state', async () => {
  const gate = createDeferred();
  let first = true;
  const fixture = await loadPendingBatchFixture({
    id: 'pending-batch-rapid',
    beforeAccept: async () => {
      if (first) {
        first = false;
        await gate.promise;
      }
    },
  });
  fixture.elements['asset-review-search'].value = 'Needs_';
  vm.runInContext("state.assetReviewFilter = 'missing'; state.assetReviewQuery = 'Needs_';", fixture.renderer);
  fixture.renderer.applyAssetReviewFilter();

  const firstRun = fixture.renderer.submitAssetReviewBatchDecision('include');
  const repeatedRun = fixture.renderer.submitAssetReviewBatchDecision('include');
  assert.equal(await repeatedRun, undefined);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.elements['btn-include-all-existing'].getAttribute('aria-busy'), 'true');

  gate.resolve();
  assert.equal(await firstRun, true);
  assert.equal(fixture.calls.length, 4);
  assert.equal(fixture.elements['asset-review-search'].value, 'Needs_');
  assert.equal(vm.runInContext('state.assetReviewFilter', fixture.renderer), 'missing');
  assert.equal(vm.runInContext('state.assetReviewQuery', fixture.renderer), 'Needs_');
  assert.equal(fixture.elements['asset-review-workspace'].classList.contains('hidden'), false);
});

test('Needs Review bulk controls remain disabled when no pending item has an individual target', async () => {
  const project = createPendingBatchProject('pending-batch-empty-eligible');
  project.pendingFiles = [{ name: 'No identity.png', ext: '.png' }];
  const fixture = await loadPendingBatchFixture({ project });

  assert.equal(fixture.elements['btn-include-all-existing'].disabled, true);
  assert.equal(fixture.elements['btn-skip-all-existing'].disabled, true);
  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('include'), false);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.getPersisted().pendingFiles, [{ name: 'No identity.png', ext: '.png' }]);
});

test('Needs Review "Include or Exclude" rows expose one square [+] and [x] each', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'pending-no-individual-actions' });
  for (const row of fixture.elements['pending-file-list'].children) {
    assert.equal(row.children.some(child => child.tagName === 'BUTTON'), false);
    assert.equal(row.children.some(child => child.className === 'pending-actions'), false);
    const group = row.children.find(child => child.className === 'pending-row-actions');
    assert.ok(group);
    assert.deepEqual(group.children.map(button => button.dataset.rowAction), ['include', 'exclude']);
    assert.equal(group.children.every(button => button.tagName === 'BUTTON' && button.title === undefined), true);
  }
  assert.equal(fixture.elements['btn-include-all-existing'].textContent, 'Include All (4)');
  assert.equal(fixture.elements['btn-skip-all-existing'].textContent, 'Exclude All (4)');
});

test('Needs Review batch recovery copy names list-level retry actions', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.doesNotMatch(source, /Try the individual actions/);
  assert.match(source, /Review the list and try the batch action again/);
});

test('Review Before Packaging uses the approved terminology and retains keyboard and accessibility semantics', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<span[^>]*>Needs Review<\/span>/);
  assert.match(html, /data-asset-filter="missing"[^>]*aria-pressed="false">Needs Review/);
  assert.doesNotMatch(html, /<p>Crate automatically includes files/);
  assert.match(html, /<h2 class="asset-panel-title" id="pending-header">Needs Review<\/h2>/);
  assert.match(html, /<button type="button"[^>]*id="btn-include-all-existing"[^>]*>Include All \(0\)<\/button>/);
  assert.match(html, /<button type="button"[^>]*id="btn-skip-all-existing"[^>]*>Exclude All \(0\)<\/button>/);
  assert.match(html, /id="btn-include-all-existing"[^>]*aria-label="Include 0 assets"/);
  assert.match(html, /id="btn-skip-all-existing"[^>]*aria-label="Exclude 0 assets"/);

  const fixture = await loadPendingBatchFixture({ id: 'pending-accessibility' });
  assert.equal(fixture.elements['btn-include-all-existing'].getAttribute('aria-label'), 'Include 4 assets');
  assert.equal(fixture.elements['btn-skip-all-existing'].getAttribute('aria-label'), 'Exclude 4 assets');
  assert.equal(fixture.elements['btn-include-all-existing'].getAttribute('aria-busy'), 'false');
  assert.equal(fixture.elements['btn-skip-all-existing'].getAttribute('aria-busy'), 'false');
  const pendingRow = fixture.elements['pending-file-list'].children[0];
  const pendingStateBadge = pendingRow.children.find(child => child.className === 'pending-state-badge');
  const pendingCopy = pendingRow.children.find(child => child.className === 'pending-file-copy');
  assert.equal(pendingStateBadge.textContent, 'Include or Exclude');
  assert.match(pendingCopy.children[1].textContent, /Crate isn’t sure it belongs\./);

  const needsSaveProject = createPendingBatchProject('pending-accessibility-needs-save');
  needsSaveProject.pendingFiles = [{
    ...needsSaveProject.pendingFiles[0],
    captureState: 'needs-save',
  }];
  const needsSaveFixture = await loadPendingBatchFixture({ project: needsSaveProject });
  const needsSaveRow = needsSaveFixture.elements['pending-file-list'].children[0];
  assert.equal(
    needsSaveRow.children.find(child => child.className === 'pending-state-badge').textContent,
    'Needs Save',
  );
  assert.match(
    needsSaveRow.children.find(child => child.className === 'pending-file-copy').children[1].textContent,
    /Save to make package-ready\./,
  );
});

test('per-file Existing Asset exclusion keeps the row available for Include All restoration', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const source = {
    name: 'Workspace.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source',
    protectedSource: true, visualIdentity: 'source-identity', visualRevision: 'source-revision',
  };
  const existing = {
    name: 'Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset',
    protectedSource: false, excluded: false,
    visualIdentity: 'existing-identity', visualRevision: 'existing-revision',
  };
  const project = {
    id: 'existing-x-restoration',
    name: 'Existing X restoration',
    type: 'branding',
    status: 'watching',
    files: [source, existing],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const updatedProject = {
    ...project,
    files: [source, { ...existing, excluded: true }],
    excludedAssetKeys: ['existing-key'],
  };
  const removals = [];
  const renderer = loadRendererHelpers(document, { crate: {
    removeFile: async (...args) => { removals.push(args); },
    getProjects: async () => [updatedProject],
    getAssetWorkspace: async () => ({ projectId: project.id, files: updatedProject.files, pendingFiles: [] }),
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  renderer.renderAssetWorkspace(project, {}, project.files);
  const removeButton = elements['existing-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
  removeButton.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(removals, [[project.id, existing.visualIdentity]]);
  assert.equal(elements['existing-assets-list'].children.length, 1);
  assert.equal(elements['existing-assets-list'].children[0].className.includes('is-excluded'), true);
  assert.equal(elements['btn-include-all-existing'].disabled, false);
  assert.equal(elements['btn-skip-all-existing'].disabled, true);
});

test('excluded Added While Working assets remain visible and restore without a file picker', async () => {
  const { document, elements, assetFilters } = createInteractiveRendererDom();
  const source = {
    name: 'Workspace.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source',
    protectedSource: true, visualIdentity: 'added-source-identity', visualRevision: 'added-source-revision',
  };
  const added = {
    name: 'Added.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset',
    protectedSource: false, excluded: true, appFamily: 'illustrator', sourceName: 'Workspace.ai',
    visualIdentity: 'added-asset-identity', visualRevision: 'added-asset-revision',
  };
  const project = {
    id: 'added-x-restoration', name: 'Added X restoration', type: 'branding', status: 'watching',
    files: [source, added], pendingFiles: [], excludedAssetKeys: ['added-key'],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const restoredProject = {
    ...project,
    files: [source, { ...added, excluded: false }],
    excludedAssetKeys: [],
  };
  const toggles = [];
  const renderer = loadRendererHelpers(document, { crate: {
    removeFile: async (...args) => { toggles.push(args); },
    getProjects: async () => [restoredProject],
    getAssetWorkspace: async () => ({ projectId: project.id, files: restoredProject.files, pendingFiles: [] }),
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  renderer.renderAssetWorkspace(project, {}, project.files);

  assert.equal(elements['filter-count-excluded'].textContent, '1');
  assert.equal(elements['added-assets-list'].children.length, 1);
  const excludedRow = elements['added-assets-list'].children[0];
  assert.equal(excludedRow.className.includes('is-excluded'), true);
  const restoreButton = excludedRow.children.find(child => child.tagName === 'BUTTON');
  // Excluded assets offer only the square [+]: drawn in CSS, no text, no hover title.
  assert.equal(restoreButton.dataset.rowAction, 'include');
  assert.equal(getElementTreeText(restoreButton).trim(), '');
  assert.equal(restoreButton.title, undefined);
  assert.equal(restoreButton.getAttribute('aria-label'), 'Include Added.png');

  vm.runInContext("state.assetReviewFilter = 'excluded';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(assetFilters.find(button => button.dataset.assetFilter === 'excluded').getAttribute('aria-pressed'), 'true');
  restoreButton.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(toggles, [[project.id, added.visualIdentity]]);
  assert.equal(elements['filter-count-excluded'].textContent, '0');
  assert.equal(elements['added-assets-list'].children.length, 0);
});

test('failed first-scan sources expose accessible recovery while healthy sources remain protected', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const failedSource = {
    name: 'Failed Source.ai', ext: '.ai', assetOrigin: null, projectRole: 'source',
    protectedSource: true, sourceRecoveryAllowed: true,
    visualIdentity: 'failed-source-identity', visualRevision: 'failed-source-revision',
  };
  const project = {
    id: 'failed-source-recovery',
    name: 'Failed source recovery',
    type: 'branding',
    status: 'watching',
    files: [failedSource],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'awaiting-first-scan', decision: null, establishedAt: null },
  };
  const recoveredProject = {
    ...project,
    files: [],
    assetBaseline: { status: 'empty', decision: null, establishedAt: 2 },
  };
  const removals = [];
  const renderer = loadRendererHelpers(document, { crate: {
    removeFile: async (...args) => { removals.push(args); },
    getProjects: async () => [recoveredProject],
    getAssetWorkspace: async () => ({ projectId: project.id, files: [], pendingFiles: [] }),
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  renderer.renderAssetWorkspace(project, {}, project.files);

  const failedRow = elements['project-file-list'].children[0];
  const recoveryButton = failedRow.children.find(child => child.className === 'app-file-recovery');
  assert.equal(getElementTreeText(failedRow).includes('Scan failed'), true);
  assert.equal(recoveryButton.textContent, 'Remove');
  assert.equal(
    recoveryButton.getAttribute('aria-label'),
    'Remove Failed Source.ai and recover this project from the failed first scan'
  );
  recoveryButton.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(removals, [[project.id, failedSource.visualIdentity]]);
  assert.equal(elements['project-file-list'].children[0].className, 'asset-panel-empty');

  const healthySource = {
    ...failedSource,
    name: 'Healthy Source.ai',
    sourceRecoveryAllowed: false,
    visualIdentity: 'healthy-source-identity',
    visualRevision: 'healthy-source-revision',
  };
  const healthyProject = {
    ...project,
    id: 'healthy-source-protection',
    files: [healthySource],
    assetBaseline: { status: 'empty', decision: null, establishedAt: 3 },
  };
  renderer.renderAssetWorkspace(healthyProject, {}, healthyProject.files);
  const healthyRow = elements['project-file-list'].children[0];
  assert.equal(getElementTreeText(healthyRow).includes('Ready'), true);
  assert.equal(healthyRow.children.some(child => child.tagName === 'BUTTON'), false);
});

test('file visuals prefer raster thumbnails, then native icons, then bounded extension badges', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const pngData = `data:image/png;base64,${Buffer.from('visual').toString('base64')}`;
  const project = {
    id: 'visual-fallback-order',
    files: [
      { name: 'Photo.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', visualIdentity: 'visual-Photo.png', visualRevision: 'revision-photo' },
      { name: 'Layout.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'asset', visualIdentity: 'visual-Layout.ai', visualRevision: 'revision-layout' },
      { name: 'Archive.xyz', ext: '.xyz', assetOrigin: 'added', projectRole: 'asset', visualIdentity: 'visual-Archive.xyz', visualRevision: 'revision-archive' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {
    getFileVisual: async (projectId, identity, revision) => {
      assert.equal(projectId, project.id);
      assert.match(revision, /^revision-/);
      if (identity.endsWith('Photo.png')) return { kind: 'thumbnail', dataUrl: pngData };
      if (identity.endsWith('Layout.ai')) return { kind: 'icon', dataUrl: pngData };
      return { kind: 'fallback' };
    },
  } });

  const visuals = project.files.map(file => renderer.createFileVisual(project.id, file));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(visuals[0].classList.contains('is-thumbnail'), true);
  assert.equal(visuals[0].dataset.fileIdentity, undefined);
  assert.equal(visuals[1].classList.contains('is-icon'), true);
  assert.equal(visuals[2].children[0].textContent, 'XYZ');
});

function assertNormalWorkingFileFlow(list, count) {
  assert.equal(list.__assetReviewVirtualState, undefined);
  assert.equal(list.classList.contains('asset-virtual-list'), false);
  assert.equal(list.listeners.scroll?.length || 0, 0);
  assert.equal(list.style.height || '', '');
  assert.equal(list.style.position || '', '');
  assert.equal(list.style['--asset-review-logical-height'], undefined);
  assert.equal(list.children.length, Math.max(1, count));
  for (const row of list.children) {
    for (const property of ['position', 'top', 'left', 'right', 'minHeight']) {
      assert.equal(row.style[property] || '', '', `normal flow must not retain ${property}`);
    }
    assert.equal(row.dataset.assetIndex, undefined);
    assert.equal(row.getAttribute('aria-posinset'), undefined);
    assert.equal(row.getAttribute('aria-setsize'), undefined);
  }
}

test('dashboard Working Files preserves normal flow and source controls for empty, single, and multiple sources', async () => {
  const { document, elements } = createInteractiveRendererDom();
  let current;
  let previewRequests = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async () => current.workspace,
    getFileVisual: async () => { previewRequests += 1; return { kind: 'fallback' }; },
  } });
  for (const count of [0, 1, 4, 0, 4]) {
    const files = Array.from({ length: count }, (_, index) => ({
      name: `Working_${index}.ai`, ext: '.ai', appFamily: 'illustrator',
      projectRole: 'source', protectedSource: true, sourceRecoveryAllowed: index === 3,
      visualIdentity: `working-${index}`, visualRevision: `working-revision-${index}`,
    }));
    current = {
      project: { id: 'working-flow', files, pendingFiles: [], excludedAssetKeys: [] },
      workspace: { projectId: 'working-flow', files, pendingFiles: [] },
    };
    renderer.testProject = current.project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
    await renderer.renderFiles();
    const list = elements['project-file-list'];
    assertNormalWorkingFileFlow(list, count);
    assert.equal(elements['project-file-count'].textContent, String(count));
    if (count === 0) {
      assert.equal(list.children[0].textContent, 'Add a project file to begin.');
    } else {
      assert.match(getElementTreeText(list.children[0]), /Ready/);
      assert.equal(list.children[0].children.some(child => child.tagName === 'BUTTON'), false);
      if (count === 4) {
        const recovery = list.children[3].children.find(child => child.tagName === 'BUTTON');
        assert.equal(recovery.className, 'app-file-recovery');
        assert.match(recovery.getAttribute('aria-label'), /Remove Working_3.ai and recover/);
      }
      list.scrollTop = 91;
      const row = list.children[0];
      await renderer.renderFiles();
      assert.equal(list.children[0], row);
      assert.equal(list.scrollTop, 91, 'same-project refresh preserves dashboard scrolling');
    }
  }
  assert.equal(previewRequests, 0);
});

test('dashboard and Review Assets switching keeps layout modes and project-owned state separate', async () => {
  const first = createUiSmoothnessFixture({ assetCount: 500 });
  const second = cloneTestValue(first);
  second.project.id = 'working-flow-project-b';
  second.workspace.projectId = second.project.id;
  let current = first;
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: { getAssetWorkspace: async () => current.workspace } });
  renderer.testProjects = [first.project, second.project];
  vm.runInContext('state.projects = testProjects; state.selectedProjectId = testProjects[0].id;', renderer);
  await renderer.renderFiles();
  const working = elements['project-file-list'];
  const added = elements['added-assets-list'];
  const workingRow = working.children[0];
  working.scrollTop = 25;
  renderer.openAssetReviewWorkspace();
  added.clientHeight = 460;
  added.scrollTop = 240 * 58;
  added.dispatchEvent({ type: 'scroll' });
  const selected = added.children[0];
  selected.click();
  renderer.closeAssetReviewWorkspace();
  await renderer.renderFiles();
  assertNormalWorkingFileFlow(working, first.expected.representedSourceFiles);
  assert.equal(working.children[0], workingRow);
  assert.equal(working.scrollTop, 25);
  renderer.openAssetReviewWorkspace();
  assert.equal(added.children[0], selected);
  assert.equal(selected.getAttribute('aria-selected'), 'true');
  assert.ok(added.children.length > 0 && added.children.length <= 36);
  assert.equal(added.listeners.scroll.length, 1);
  assert.equal(selected.style.top, `${Number(selected.dataset.assetIndex) * 58}px`);
  current = second;
  vm.runInContext('state.selectedProjectId = testProjects[1].id;', renderer);
  await renderer.renderFiles();
  renderer.closeAssetReviewWorkspace();
  assertNormalWorkingFileFlow(working, second.expected.representedSourceFiles);
  assert.notEqual(working.children[0], workingRow);
  assert.equal(working.scrollTop, 0);
  assert.equal(vm.runInContext('state.assetReviewSelectedKey', renderer), null);
  assert.equal(added.listeners.scroll.length, 1);
  assert.ok(added.children.every(row => row.getAttribute('aria-selected') === 'false'));
});

test('shared panel renderer drops prior virtual rows when returning a list to normal flow', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document);
  const file = { name: 'Working.ai', projectRole: 'source', protectedSource: true, visualIdentity: 'working' };
  const project = { id: 'mode-transition', files: [file] };
  const list = document.querySelector('#project-file-list');
  renderer.renderAssetPanelList(list, project, [file], { virtualized: true, loadVisual: false });
  const virtualRow = list.children[0];
  assert.equal(virtualRow.style.position, 'absolute');
  renderer.renderAssetPanelList(list, project, [file], { loadVisual: false });
  assertNormalWorkingFileFlow(list, 1);
  assert.notEqual(list.children[0], virtualRow, 'rebuild rows to discard virtual position and ARIA');
  list.dispatchEvent({ type: 'scroll' });
  assertNormalWorkingFileFlow(list, 1);
});

test('Review Assets virtualizes 30, 263, and 500 asset datasets without default preview requests', async () => {
  for (const assetCount of [30, 263, 500]) {
    const fixture = createUiSmoothnessFixture({ assetCount });
    let visualCalls = 0;
    const { document, elements } = createInteractiveRendererDom();
    const renderer = loadRendererHelpers(document, {
      crate: {
        getProjects: async () => [fixture.project],
        getAssetWorkspace: async () => fixture.workspace,
        getFileVisual: async () => {
          visualCalls += 1;
          return { kind: 'fallback' };
        },
      },
    });
    renderer.testProject = fixture.project;
    vm.runInContext(`
      state.projects = [testProject];
      state.selectedProjectId = testProject.id;
      state.assetReviewOpen = true;
    `, renderer);
    elements['tab-projects'].classList.remove('active');
    elements['tab-current-project'].classList.add('active');

    await renderer.renderFiles();

    assert.equal(visualCalls, 0);
    assert.ok(elements['existing-assets-list'].children.length <= 36);
    assert.ok(elements['added-assets-list'].children.length <= 36);
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.existing.length', renderer), Math.min(7, assetCount));
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.added.length', renderer), Math.max(0, assetCount - 7));

    elements['added-assets-list'].scrollTop = 10000;
    elements['added-assets-list'].dispatchEvent({ type: 'scroll' });
    assert.ok(elements['added-assets-list'].children.length <= 36);

    vm.runInContext("state.assetReviewFilter = 'added'; state.assetReviewQuery = 'synthetic_smoothness_asset_0250';", renderer);
    renderer.applyAssetReviewFilter();
    assert.equal(elements['added-assets-list'].children.length, assetCount >= 250 ? 1 : 0);
    if (assetCount >= 250) {
      assert.match(getElementTreeText(elements['added-assets-list'].children[0]), /0250/);
      assert.equal(elements['added-assets-list'].children[0].getAttribute('aria-setsize'), '1');
    }
  }
});

// Optional data-only input for reproducing a separately prepared workload.
// CI uses the same existing generator; this never loads a native harness.
for (const workload of [
  { file: 'small-30.json', assetCount: 30 },
  { file: 'reference-263.json', assetCount: 263 },
  { file: 'large-500.json', assetCount: 500 },
  { file: 'mixed-500.json', assetCount: 500, pendingCount: 8, excludedCount: 25 },
  { file: 'paused-mixed-500.json', assetCount: 500, pendingCount: 8, excludedCount: 25, status: 'paused' },
]) test(`renderer workload actions: ${workload.file}`, async t => {
  const inputDirectory = process.env.CRATE_RENDERER_WORKLOAD_DIR;
  let current = inputDirectory
    ? JSON.parse(fs.readFileSync(path.join(inputDirectory, workload.file), 'utf8'))
    : createUiSmoothnessFixture(workload);
  const pendingCount = workload.pendingCount || 0;
  const excludedCount = workload.excludedCount || 0;
  const status = workload.status || 'watching';
  const assets = current.workspace.files.filter(file => file.projectRole === 'asset');
  assert.equal(assets.length, workload.assetCount);
  assert.equal(current.workspace.pendingFiles.length, pendingCount);
  assert.equal(assets.filter(file => file.excluded).length, excludedCount);
  assert.equal(current.project.status, status);
  assert.equal(current.workspace.projectId, current.project.id);
  assert.deepEqual(current.project.files, current.workspace.files);
  assert.deepEqual(current.project.pendingFiles, current.workspace.pendingFiles);

  const { document, elements } = createInteractiveRendererDom();
  let workspaceReads = 0;
  let previewCalls = 0;
  let dashboardPreviewCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async projectId => {
      assert.equal(projectId, current.project.id);
      workspaceReads += 1;
      return current.workspace;
    },
    getFileVisual: async () => { previewCalls += 1; return { kind: 'fallback' }; },
  } });
  const timingsMs = {};
  const checkpoints = [];
  const measure = async (name, action) => {
    const start = process.hrtime.bigint();
    await action();
    timingsMs[name] = Number(process.hrtime.bigint() - start) / 1e6;
  };
  const bindProject = () => {
    renderer.workloadProject = current.project;
    vm.runInContext('state.projects = [workloadProject]; state.selectedProjectId = workloadProject.id;', renderer);
  };
  const lists = ['existing-assets-list', 'added-assets-list', 'pending-file-list'];
  const checkpoint = name => {
    const mounted = Object.fromEntries(lists.map(id => [id, elements[id].children.length]));
    for (const count of Object.values(mounted)) assert.ok(count <= 36);
    assert.equal(previewCalls, dashboardPreviewCalls, 'review actions do not request additional previews');
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.existing.length', renderer), 7);
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.added.length', renderer), workload.assetCount - 7);
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.missing.length', renderer), pendingCount);
    assert.equal(vm.runInContext('state.assetReviewLogicalItems.added.filter(file => file.excluded).length', renderer), excludedCount);
    assertNormalWorkingFileFlow(elements['project-file-list'], 4);
    checkpoints.push({ name, mounted, workspaceReads, previewCalls });
  };
  bindProject();
  elements['tab-projects'].classList.remove('active');
  elements['tab-current-project'].classList.add('active');
  await measure('initialRender', () => renderer.renderFiles());
  // Recent dashboard cards intentionally request previews. Settle their
  // mocked queue before accounting for the no-default-preview review surface.
  await new Promise(resolve => setImmediate(resolve));
  dashboardPreviewCalls = previewCalls;
  assert.equal(dashboardPreviewCalls, 5);
  await measure('openReview', () => renderer.openAssetReviewWorkspace());
  checkpoint('open');
  const list = elements['added-assets-list'];
  list.clientHeight = 460;
  await measure('scrollMiddle', () => {
    list.scrollTop = Math.floor((workload.assetCount - 7) / 2) * 58;
    list.dispatchEvent({ type: 'scroll' });
  });
  checkpoint('middle');
  await measure('scrollEnd', () => {
    list.scrollTop = Number.MAX_SAFE_INTEGER;
    list.dispatchEvent({ type: 'scroll' });
  });
  assert.equal(list.children.at(-1).getAttribute('aria-posinset'), String(workload.assetCount - 7));
  checkpoint('end');
  await measure('search', () => {
    vm.runInContext("state.assetReviewQuery = 'synthetic_smoothness_asset_0250';", renderer);
    renderer.applyAssetReviewFilter();
  });
  assert.equal(list.children.length, workload.assetCount >= 250 ? 1 : 0);
  if (list.children.length) assert.match(getElementTreeText(list.children[0]), /0250/);
  checkpoint('search');

  if (pendingCount) {
    vm.runInContext("state.assetReviewFilter = 'missing'; state.assetReviewQuery = '';", renderer);
    renderer.applyAssetReviewFilter();
    assert.equal(elements['pending-file-list'].__assetReviewVirtualState.items.length, pendingCount);
    checkpoint('missing');
    vm.runInContext("state.assetReviewFilter = 'excluded';", renderer);
    renderer.applyAssetReviewFilter();
    assert.equal(list.__assetReviewVirtualState.items.length, excludedCount);
    checkpoint('excluded');
  }
  await measure('clearAndSelect', () => {
    vm.runInContext("state.assetReviewFilter = 'added'; state.assetReviewQuery = 'synthetic';", renderer);
    list.scrollTop = 0;
    renderer.applyAssetReviewFilter();
    list.children[0].click();
    elements['asset-review-search'].value = 'synthetic';
    elements['asset-review-search'].focus();
    elements['app-content'].scrollTop = 317;
  });
  const selectedRow = list.children[0];
  const selectedKey = selectedRow.dataset.renderKey;
  const assertRetainedInteraction = () => {
    assert.equal(list.children[0], selectedRow);
    assert.equal(vm.runInContext('state.assetReviewSelectedKey', renderer), selectedKey);
    assert.equal(selectedRow.getAttribute('aria-selected'), 'true');
    assert.equal(vm.runInContext('state.assetReviewFilter', renderer), 'added');
    assert.equal(vm.runInContext('state.assetReviewQuery', renderer), 'synthetic');
    assert.equal(document.activeElement, elements['asset-review-search']);
    assert.equal(elements['app-content'].scrollTop, 317);
    assert.equal(current.project.status, status);
  };
  current = cloneTestValue(current);
  bindProject();
  await measure('identicalRefresh', () => renderer.renderFiles());
  assertRetainedInteraction();
  checkpoint('identicalRefresh');

  current = cloneTestValue(current);
  const changed = current.workspace.files.filter(file => file.projectRole === 'asset' && file.assetOrigin === 'added' && !file.excluded)[1];
  const renamed = 'Synthetic changed unselected row.png';
  for (const files of [current.project.files, current.workspace.files]) {
    const file = files.find(item => item.visualIdentity === changed.visualIdentity);
    file.name = renamed;
    file.visualRevision += '-changed';
  }
  bindProject();
  await measure('changedRefresh', () => renderer.renderFiles());
  assertRetainedInteraction();
  assert.ok(getElementTreeText(list).includes(renamed));
  checkpoint('changedRefresh');
  assert.equal(workspaceReads, 3);
  t.diagnostic(JSON.stringify({
    workload: workload.file,
    fixtureSource: inputDirectory ? 'prepared-json' : 'existing-generator',
    assetCount: workload.assetCount, pendingCount, excludedCount, status,
    workspaceReads, dashboardPreviewCalls, reviewPreviewCalls: previewCalls - dashboardPreviewCalls,
    previewCalls, checkpoints, timingsMs,
    qualification: 'One Node/VM sample per action; no desktop timing or performance acceptance claim.',
  }));
});

test('Review Assets preserves filter, selection, focus, and stable row identity across refresh', async () => {
  const fixture = createUiSmoothnessFixture({ assetCount: 30 });
  const { document, elements } = createInteractiveRendererDom();
  const updatedFixture = createUiSmoothnessFixture({ assetCount: 30 });
  updatedFixture.project.files[4].name = 'Synthetic_Smoothness_Asset_0004_Updated.png';
  updatedFixture.workspace.files[4].name = updatedFixture.project.files[4].name;
  let workspace = fixture.workspace;
  const renderer = loadRendererHelpers(document, {
    crate: {
      getProjects: async () => [workspace === fixture.workspace ? fixture.project : updatedFixture.project],
      getAssetWorkspace: async () => workspace,
    },
  });
  renderer.testProject = fixture.project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.assetReviewOpen = true;
    state.assetReviewFilter = 'added';
    state.assetReviewQuery = 'synthetic_smoothness_asset';
  `, renderer);
  elements['tab-projects'].classList.remove('active');
  elements['tab-current-project'].classList.add('active');
  await renderer.renderFiles();

  const selectedRow = elements['added-assets-list'].children[0];
  const selectedKey = selectedRow.dataset.renderKey;
  selectedRow.click();
  elements['asset-review-search'].focus();
  elements['app-content'].scrollTop = 317;
  workspace = updatedFixture.workspace;
  vm.runInContext('state.projects = [testProject];', renderer);
  await renderer.renderFiles();

  assert.equal(vm.runInContext('state.assetReviewFilter', renderer), 'added');
  assert.equal(vm.runInContext('state.assetReviewQuery', renderer), 'synthetic_smoothness_asset');
  assert.equal(vm.runInContext('state.assetReviewSelectedKey', renderer), selectedKey);
  assert.equal(elements['app-content'].scrollTop, 317);
  assert.equal(document.activeElement, elements['asset-review-search']);
  assert.equal(elements['added-assets-list'].children[0].dataset.renderKey, selectedKey);
  assert.equal(elements['added-assets-list'].children[0].getAttribute('aria-selected'), 'true');
});

function loadSmoothnessCompletionCheck(renderer) {
  const source = fs.readFileSync(path.join(__dirname, 'ui-smoothness-electron-baseline.js'), 'utf8');
  const start = source.indexOf('function isAssetWorkspaceReady(');
  const end = source.indexOf('\nasync function settleLayout(', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), renderer);
  return renderer.isAssetWorkspaceReady;
}

test('smoothness completion accepts actual empty and mixed production lists and rejects incomplete renders', async () => {
  for (const [assetCount, addedOnly] of [[0, false], [7, false], [7, true], [30, false]]) {
    const fixture = createUiSmoothnessFixture({ assetCount });
    if (addedOnly) {
      fixture.workspace.files.forEach(file => { if (file.projectRole === 'asset') file.assetOrigin = 'added'; });
      fixture.expected.existingAssets = 0;
      fixture.expected.addedAssets = assetCount;
    }
    const { document, elements } = createInteractiveRendererDom();
    const renderer = loadRendererHelpers(document, { crate: { getAssetWorkspace: async () => fixture.workspace } });
    renderer.testProject = fixture.project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
    const ready = loadSmoothnessCompletionCheck(renderer);
    assert.equal(ready(fixture.expected), false, 'unrendered lists must not pass even for zero assets');
    await renderer.renderFiles();
    assert.equal(ready(fixture.expected), true);
    const sourceList = elements['project-file-list'];
    const sourceRow = sourceList.children[0];
    sourceList.removeChild(sourceRow);
    assert.equal(ready(fixture.expected), false, 'missing working files must not pass');
    sourceList.insertBefore(sourceRow, sourceList.children[0]);
    sourceRow.style.position = 'absolute';
    assert.equal(ready(fixture.expected), false, 'virtual positioning in Working Files must not pass');
    sourceRow.style.position = '';
    assert.equal(ready(fixture.expected), true);
    if (assetCount > 0) {
      const populated = elements[addedOnly ? 'added-assets-list' : 'existing-assets-list'];
      const height = populated.style.height;
      populated.style.height = '';
      assert.equal(ready(fixture.expected), false, 'missing Review Assets geometry must not pass');
      populated.style.height = height;
      const row = populated.children[0];
      const size = row.getAttribute('aria-setsize');
      row.setAttribute('aria-setsize', '999');
      assert.equal(ready(fixture.expected), false, 'stale virtual positional semantics must not pass');
      row.setAttribute('aria-setsize', size);
    }
    if (assetCount === 7) {
      const emptyList = elements[addedOnly ? 'existing-assets-list' : 'added-assets-list'];
      const placeholder = emptyList.children[0];
      emptyList.removeChild(placeholder);
      assert.equal(ready(fixture.expected), false, 'missing empty state must not pass');
      emptyList.appendChild(placeholder);
      assert.equal(ready(fixture.expected), true);
    }
    const row = sourceList.children[0];
    row.setAttribute('aria-setsize', '999');
    assert.equal(ready(fixture.expected), false, 'Working Files must not retain virtual positional semantics');
  }
});

test('already mounted deep rows are repositioned through search and final rows remain reachable at 30/263/500', async () => {
  for (const assetCount of [30, 263, 500]) {
    const fixture = createUiSmoothnessFixture({ assetCount });
    const { document, elements } = createInteractiveRendererDom();
    let previewRequests = 0;
    const renderer = loadRendererHelpers(document, { crate: {
      getAssetWorkspace: async () => fixture.workspace,
      getFileVisual: async () => { previewRequests += 1; return { kind: 'fallback' }; },
    } });
    renderer.testProject = fixture.project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id; state.assetReviewOpen = true;', renderer);
    await renderer.renderFiles();
    const list = elements['added-assets-list'];
    list.clientHeight = 460;
    const targetIndex = assetCount === 30 ? 18 : 242;
    list.scrollTop = targetIndex * 58;
    list.dispatchEvent({ type: 'scroll' });
    const target = list.children.find(row => row.dataset.assetIndex === String(targetIndex));
    assert.ok(target, 'search target must already be mounted deep in the list');
    const key = target.dataset.renderKey;
    const file = list.__assetReviewAllItems[targetIndex];
    assert.equal(target.style.top, `${targetIndex * 58}px`);
    target.click();
    renderer.searchName = file.name;
    vm.runInContext('state.assetReviewQuery = searchName;', renderer);
    renderer.applyAssetReviewFilter();
    assert.equal(list.children.length, 1);
    assert.equal(list.children[0], target, 'exercise the reused-row path');
    assert.equal(target.style.top, '0px');
    assert.equal(target.dataset.assetIndex, '0');
    assert.equal(target.getAttribute('aria-posinset'), '1');
    assert.equal(target.getAttribute('aria-setsize'), '1');
    assert.equal(target.getAttribute('aria-selected'), 'true');
    assert.equal(list.scrollTop, 0);

    vm.runInContext("state.assetReviewQuery = '';", renderer);
    renderer.applyAssetReviewFilter();
    list.scrollTop = targetIndex * 58;
    list.dispatchEvent({ type: 'scroll' });
    const restored = list.children.find(row => row.dataset.renderKey === key);
    assert.ok(restored);
    assert.equal(restored.style.top, `${targetIndex * 58}px`);
    assert.equal(restored.dataset.assetIndex, String(targetIndex));
    assert.equal(restored.getAttribute('aria-posinset'), String(targetIndex + 1));
    assert.equal(restored.getAttribute('aria-setsize'), String(assetCount - 7));
    assert.equal(restored.getAttribute('aria-selected'), 'true');
    list.scrollTop = Number.MAX_SAFE_INTEGER;
    list.dispatchEvent({ type: 'scroll' });
    const last = list.children.at(-1);
    assert.equal(last.dataset.assetIndex, String(assetCount - 8));
    assert.equal(last.getAttribute('aria-posinset'), String(assetCount - 7));
    assert.ok(Number.parseInt(last.style.top, 10) < list.scrollTop + list.clientHeight);
    assert.ok(list.children.length > 0 && list.children.length <= 36);
    assert.equal(previewRequests, 0);
  }
});

test('project switches clear selection and row action ownership even for shared visual identities', async () => {
  const first = createUiSmoothnessFixture({ assetCount: 30 });
  const second = cloneTestValue(first);
  second.project.id = 'synthetic-shared-identity-project-b';
  second.workspace.projectId = second.project.id;
  let current = first;
  const { document, elements } = createInteractiveRendererDom();
  const removals = [];
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async () => current.workspace,
    getProjects: async () => [first.project, second.project],
    removeFile: async (...args) => { removals.push(args); },
  } });
  renderer.testProjects = [first.project, second.project];
  vm.runInContext('state.projects = testProjects; state.selectedProjectId = testProjects[0].id;', renderer);
  await renderer.renderFiles();
  const list = elements['added-assets-list'];
  const oldRow = list.children[0];
  oldRow.click();
  assert.equal(oldRow.getAttribute('aria-selected'), 'true');
  await renderer.renderFiles();
  assert.equal(list.children[0], oldRow, 'same project retains its row');
  assert.equal(oldRow.getAttribute('aria-selected'), 'true');
  current = second;
  vm.runInContext('state.selectedProjectId = testProjects[1].id;', renderer);
  await renderer.renderFiles();
  assert.equal(vm.runInContext('state.assetReviewSelectedKey', renderer), null);
  assert.notEqual(list.children[0], oldRow);
  assert.equal(list.children[0].getAttribute('aria-selected'), 'false');
  list.children[0].children.find(child => child.tagName === 'BUTTON').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(removals.length, 1);
  assert.equal(removals[0][0], second.project.id);
});

test('project switches clear Working Files synchronously and fence delayed workspace responses', async () => {
  const oldSource = {
    path: '/synthetic/old-project.ai',
    name: 'Old_Project.ai',
    ext: '.ai',
    assetOrigin: 'added',
    projectRole: 'source',
    protectedSource: true,
    visualIdentity: 'old-project-source',
    visualRevision: 'old-project-source-r1',
  };
  const newSource = {
    path: '/synthetic/new-project.ai',
    name: 'New_Project.ai',
    ext: '.ai',
    assetOrigin: 'added',
    projectRole: 'source',
    protectedSource: true,
    visualIdentity: 'new-project-source',
    visualRevision: 'new-project-source-r1',
  };
  const oldProject = {
    id: 'old-project',
    name: 'Old Project',
    status: 'watching',
    files: [oldSource],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const newProject = {
    id: 'new-project',
    name: 'New Project',
    status: 'watching',
    files: [newSource],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const oldWorkspaceRefresh = createDeferred();
  const newWorkspace = createDeferred();
  let workspaceCalls = 0;
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {
    crate: {
      getAssetWorkspace: projectId => {
        workspaceCalls += 1;
        if (workspaceCalls === 1) {
          return Promise.resolve({ projectId: oldProject.id, files: [oldSource], pendingFiles: [] });
        }
        if (projectId === oldProject.id) return oldWorkspaceRefresh.promise;
        return newWorkspace.promise;
      },
    },
  });
  renderer.testProjects = [oldProject, newProject];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.assetReviewOpen = true;
  `, renderer);

  await renderer.renderFiles();
  const oldRow = elements['working-assets-list'].children[0];
  assert.equal(getElementTreeText(oldRow).includes(oldSource.name), true);
  assert.equal(getElementTreeText(oldRow).includes('Ready'), true);

  const delayedOldRender = renderer.renderFiles();
  vm.runInContext('state.selectedProjectId = testProjects[1].id;', renderer);
  const delayedNewRender = renderer.renderFiles();

  assert.equal(elements['working-assets-list'].children.length, 0);
  assert.equal(vm.runInContext('state.assetReviewLogicalItems.working.length', renderer), 0);
  assert.equal(vm.runInContext('state.assetReviewProjectId', renderer), newProject.id);

  newWorkspace.resolve({ projectId: newProject.id, files: [newSource], pendingFiles: [] });
  await delayedNewRender;

  const renderedNewRows = elements['working-assets-list'].children;
  assert.equal(renderedNewRows.length, 1);
  assert.equal(getElementTreeText(renderedNewRows[0]).includes(newSource.name), true);
  assert.equal(getElementTreeText(elements['working-assets-list']).includes(oldSource.name), false);

  oldWorkspaceRefresh.resolve({ projectId: oldProject.id, files: [oldSource], pendingFiles: [] });
  await delayedOldRender;

  const finalRows = elements['working-assets-list'].children;
  assert.equal(finalRows.length, 1);
  assert.equal(getElementTreeText(finalRows[0]).includes(newSource.name), true);
  assert.equal(getElementTreeText(finalRows[0]).includes(oldSource.name), false);
  assert.equal(new Set(finalRows.map(row => row.dataset.renderKey)).size, 1);
  assert.equal(vm.runInContext('state.assetReviewLogicalItems.working.length', renderer), 1);
  assert.equal(vm.runInContext('state.assetWorkspace.projectId', renderer), newProject.id);
});

test('delayed Existing Assets workspace responses cannot reopen a prior project modal', async () => {
  const oldProject = {
    id: 'modal-old-project',
    name: 'Modal Old Project',
    status: 'watching',
    files: [
      { name: 'Old.ai', path: '/synthetic/Old.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true },
      { name: 'Old.png', path: '/synthetic/Old.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null },
  };
  const newProject = {
    id: 'modal-new-project',
    name: 'Modal New Project',
    status: 'watching',
    files: [{ name: 'New.ai', path: '/synthetic/New.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const oldWorkspace = createDeferred();
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {
    crate: {
      getAssetWorkspace: async projectId => {
        if (projectId === oldProject.id) return oldWorkspace.promise;
        return { projectId: newProject.id, files: newProject.files, pendingFiles: [] };
      },
    },
  });
  renderer.testProjects = [oldProject, newProject];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);

  const staleModal = renderer.showExistingAssetsDecisionModal(oldProject);
  await new Promise(resolve => setImmediate(resolve));
  renderer.setSelectedProject(newProject.id);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
  await renderer.renderFiles();
  assert.equal(vm.runInContext('state.assetWorkspace.projectId', renderer), newProject.id);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);

  oldWorkspace.resolve({ projectId: oldProject.id, files: oldProject.files, pendingFiles: [] });
  await staleModal;

  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), null);
  assert.equal(vm.runInContext('state.assetWorkspace.projectId', renderer), newProject.id);
});

test('project selection synchronously invalidates Existing Assets and stale Include or Skip fails closed', async () => {
  const { document, elements, tabs } = createInteractiveRendererDom();
  const projectA = {
    id: 'existing-assets-transition-a',
    name: 'Existing Assets A',
    status: 'watching',
    files: [{ name: 'A.png', path: '/synthetic/A.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null },
  };
  const projectB = {
    id: 'existing-assets-transition-b',
    name: 'Existing Assets B',
    status: 'watching',
    files: [{ name: 'B.png', path: '/synthetic/B.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const decisions = [];
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async projectId => ({
      projectId,
      files: projectId === projectA.id ? projectA.files : projectB.files,
      pendingFiles: [],
    }),
    setExistingAssetsDecision: async (...args) => {
      decisions.push(args);
      return { success: true };
    },
    getProjects: async () => [projectA, projectB],
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);
  renderer.setupEventListeners();

  await renderer.showExistingAssetsDecisionModal(projectA);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['existing-assets-modal-list'].children[0].children[1].textContent, 'A.png');

  renderer.setSelectedProject(projectB.id);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), null);
  assert.equal(document.activeElement, tabs.find(tab => tab.dataset.tab === 'current-project'));

  assert.equal(await renderer.submitExistingAssetsDecision('include'), false);
  assert.equal(await renderer.submitExistingAssetsDecision('skip'), false);
  assert.deepEqual(decisions, []);
});

test('same-project Existing Assets workspace requests keep the newest response', async () => {
  const project = {
    id: 'same-project-workspace-race',
    name: 'Same Project Workspace Race',
    status: 'watching',
    files: [{ name: 'Current.png', path: '/synthetic/Current.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null },
  };
  const olderWorkspace = createDeferred();
  const newerWorkspace = createDeferred();
  let workspaceCalls = 0;
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {
    crate: {
      getAssetWorkspace: () => (++workspaceCalls === 1 ? olderWorkspace.promise : newerWorkspace.promise),
    },
  });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);

  const olderModal = renderer.showExistingAssetsDecisionModal(project);
  const newerModal = renderer.showExistingAssetsDecisionModal(project);
  newerWorkspace.resolve({
    projectId: project.id,
    files: [{ name: 'Newer.png', path: '/synthetic/Newer.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
  });
  await newerModal;
  assert.equal(elements['existing-assets-modal-list'].children[0].children[1].textContent, 'Newer.png');

  olderWorkspace.resolve({
    projectId: project.id,
    files: [{ name: 'Older.png', path: '/synthetic/Older.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
  });
  await olderModal;

  assert.equal(elements['existing-assets-modal-list'].children[0].children[1].textContent, 'Newer.png');
  assert.equal(vm.runInContext('state.assetWorkspace.files[0].name', renderer), 'Newer.png');
  const activeLease = vm.runInContext('activeModalLease', renderer);
  assert.equal(activeLease.id, 'modal-existing-assets');
  assert.ok(activeLease.sessionId > 1);
  assert.equal(await renderer.showExistingAssetsDecisionModal(project), false, 'visible modal lease remains authoritative');
  assert.equal(vm.runInContext('activeModalLease.id', renderer), 'modal-existing-assets');
});

test('same-project Package Review requests cannot overwrite the newest review', async () => {
  const project = {
    id: 'same-project-package-race',
    name: 'Same Project Package Race',
    status: 'watching',
    files: [{ name: 'Current.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const olderReview = createDeferred();
  const newerReview = createDeferred();
  let prepareCalls = 0;
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {
    crate: {
      preparePackageReview: () => (++prepareCalls === 1 ? olderReview.promise : newerReview.promise),
      getProjects: async () => [project],
    },
  });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);

  const olderRequest = renderer.showPackageModal({ runPreScan: false });
  const newerRequest = renderer.showPackageModal({ runPreScan: false });
  const newer = { token: 'newer-package-token', projectId: project.id, files: project.files, totalFiles: 1, materializable: true };
  newerReview.resolve(newer);
  assert.equal(await newerRequest, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), newer.token);

  olderReview.resolve({ token: 'older-package-token', projectId: project.id, files: project.files, totalFiles: 1, materializable: true });
  assert.equal(await olderRequest, false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), newer.token);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
});

test('Package Review clears on project switch, fences late responses, and renders only the new project', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'package-transition-a',
    name: 'Package Transition A',
    status: 'watching',
    files: [{ name: 'A.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const projectB = {
    id: 'package-transition-b',
    name: 'Package Transition B',
    status: 'watching',
    files: [{ name: 'B.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const lateReviewA = createDeferred();
  let prepareCalls = 0;
  const reviewFor = (project, token) => ({
    token,
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  });
  const renderer = loadRendererHelpers(document, { crate: {
    preparePackageReview: () => {
      prepareCalls += 1;
      if (prepareCalls === 2) return lateReviewA.promise;
      return prepareCalls === 1
        ? reviewFor(projectA, 'package-transition-a-initial')
        : reviewFor(projectB, 'package-transition-b');
    },
    getProjects: async () => [projectA, projectB],
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-project-name'].textContent, projectA.name);

  // Start the stale request while the modal is hidden, matching an in-flight
  // user refresh without allowing a visible modal to be replaced.
  vm.runInContext('hidePackageReviewDialog({ restoreFocus: false, preserveOpener: true });', renderer);
  const staleRequest = renderer.showPackageModal({ runPreScan: false });
  await new Promise(resolve => setImmediate(resolve));
  renderer.setSelectedProject(projectB.id);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);

  lateReviewA.resolve(reviewFor(projectA, 'package-transition-a-late'));
  assert.equal(await staleRequest, false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-project-name'].textContent, projectA.name);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-project-name'].textContent, projectB.name);
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('B.ai'), true);
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('A.ai'), false);
});

test('late Package Review confirmation success cannot complete after project switch', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'package-confirm-success-a',
    name: 'Package Confirm Success A',
    status: 'watching',
    files: [{ name: 'A.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const projectB = { ...projectA, id: 'package-confirm-success-b', name: 'Package Confirm Success B' };
  const packageResult = createDeferred();
  let packageCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => null,
    preparePackageReview: async () => ({
      token: 'package-confirm-success-token',
      projectId: projectA.id,
      files: projectA.files,
      totalFiles: 1,
      materializable: true,
    }),
    getProjects: async () => [projectA, projectB],
    packageProject: async () => {
      packageCalls += 1;
      return packageResult.promise;
    },
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  const pendingConfirmation = renderer.confirmPackage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(packageCalls, 1);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), false);

  renderer.setSelectedProject(projectB.id);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-success'].classList.contains('hidden'), true);

  packageResult.resolve({ folderPath: '/private/tmp/crate-synthetic-output/old-a', copiedCount: 1, embeddedCount: 0 });
  await pendingConfirmation;

  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectB.id);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('late Package Review change result cannot replace a newly selected project review', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'package-confirm-error-a',
    name: 'Package Confirm Error A',
    status: 'watching',
    files: [{ name: 'A.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const projectB = { ...projectA, id: 'package-confirm-error-b', name: 'Package Confirm Error B' };
  const packageResult = createDeferred();
  const reviewA = {
    token: 'package-confirm-error-a-token',
    projectId: projectA.id,
    files: projectA.files,
    totalFiles: 1,
    materializable: true,
  };
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => null,
    preparePackageReview: async () => reviewA,
    getProjects: async () => [projectA, projectB],
    packageProject: async () => packageResult.promise,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  const pendingConfirmation = renderer.confirmPackage();
  await new Promise(resolve => setImmediate(resolve));
  renderer.setSelectedProject(projectB.id);
  packageResult.resolve({ error: 'package_review_changed', review: reviewA });
  await pendingConfirmation;

  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectB.id);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('same-project Package Review refresh invalidates an in-flight confirmation', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'package-confirm-refresh-same-project',
    name: 'Package Confirm Refresh',
    status: 'watching',
    files: [{ name: 'Refresh.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const firstReview = { token: 'package-confirm-refresh-first', projectId: project.id, files: project.files, totalFiles: 1, materializable: true };
  const secondReview = { token: 'package-confirm-refresh-second', projectId: project.id, files: project.files, totalFiles: 1, materializable: true };
  const packageResult = createDeferred();
  let prepareCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => null,
    preparePackageReview: async () => (++prepareCalls === 1 ? firstReview : secondReview),
    getProjects: async () => [project],
    packageProject: async () => packageResult.promise,
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  const pendingConfirmation = renderer.confirmPackage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['modal-progress'].classList.contains('hidden'), false);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), secondReview.token);
  packageResult.resolve({ folderPath: '/private/tmp/crate-synthetic-output/stale', copiedCount: 1, embeddedCount: 0 });
  await pendingConfirmation;

  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), secondReview.token);
});

test('mismatched Package Review identity fails closed without showing another project', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'package-identity-a', name: 'Package Identity A', status: 'watching', files: [{ name: 'A.ai', ext: '.ai' }] };
  const projectB = { id: 'package-identity-b', name: 'Package Identity B', status: 'watching', files: [{ name: 'B.ai', ext: '.ai' }] };
  const renderer = loadRendererHelpers(document, { crate: {
    preparePackageReview: async () => ({ token: 'wrong-project-token', projectId: projectB.id, files: projectB.files, totalFiles: 1, materializable: true }),
    getProjects: async () => [projectA, projectB],
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('missing Package Review identity fails closed without enabling packaging', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'package-identity-missing', name: 'Package Identity Missing', status: 'watching', files: [{ name: 'Missing.ai', ext: '.ai' }] };
  const renderer = loadRendererHelpers(document, { crate: {
    preparePackageReview: async () => ({ token: 'missing-identity-token', files: project.files, totalFiles: 1, materializable: true }),
    getProjects: async () => [project],
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
  `, renderer);

  elements['btn-confirm-package'].disabled = true;
  assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('mismatched Package Review recovery leaves the renderer interactive', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'package-recovery-identity-a', name: 'Package Recovery A', status: 'watching', files: [{ name: 'A.ai', ext: '.ai' }] };
  const projectB = { id: 'package-recovery-identity-b', name: 'Package Recovery B', status: 'watching', files: [{ name: 'B.ai', ext: '.ai' }] };
  const packageResult = createDeferred();
  const reviewA = { token: 'package-recovery-a-token', projectId: projectA.id, files: projectA.files, totalFiles: 1, materializable: true };
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => null,
    preparePackageReview: async () => reviewA,
    getProjects: async () => [projectA, projectB],
    packageProject: async () => packageResult.promise,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  const pendingConfirmation = renderer.confirmPackage();
  await new Promise(resolve => setImmediate(resolve));
  packageResult.resolve({
    error: 'package_review_changed',
    review: { token: 'wrong-project-token', projectId: projectB.id, files: projectB.files, totalFiles: 1, materializable: true },
  });
  await pendingConfirmation;

  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('notification-driven Package Review does not replace an active review', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'notification-transition-a',
    name: 'Notification Transition A',
    status: 'watching',
    files: [{ name: 'A.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const projectB = {
    id: 'notification-transition-b',
    name: 'Notification Transition B',
    status: 'watching',
    files: [{ name: 'B.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [projectA, projectB],
    preparePackageReview: async () => ({
      token: 'notification-transition-b-token',
      projectId: projectB.id,
      files: projectB.files,
      totalFiles: 1,
      materializable: true,
    }),
    preScanSession: async () => null,
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);
  renderer.renderPackageReview(projectA, {
    token: 'notification-transition-a-token',
    projectId: projectA.id,
    files: projectA.files,
    totalFiles: 1,
    materializable: true,
  });
  renderer.setupMainProcessListeners();

  const transition = packageTrigger({ projectId: projectB.id });
  await transition;
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectA.id);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-project-name'].textContent, projectA.name);
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('A.ai'), true);
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('B.ai'), false);
});

test('stale notification review does not open after the user selects another project during refresh', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'notification-stale-a', name: 'Notification Stale A', status: 'watching', files: [{ name: 'A.ai', ext: '.ai' }] };
  const projectB = { id: 'notification-stale-b', name: 'Notification Stale B', status: 'watching', files: [{ name: 'B.ai', ext: '.ai' }] };
  const refresh = createDeferred();
  let packageTrigger;
  let getProjectsCalls = 0;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: () => {
      getProjectsCalls += 1;
      return getProjectsCalls === 1 ? refresh.promise : Promise.resolve([projectA, projectB]);
    },
    preparePackageReview: async () => ({ token: 'stale-notification-token', projectId: projectB.id, files: projectB.files, totalFiles: 1, materializable: true }),
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);
  renderer.setupMainProcessListeners();

  const transition = packageTrigger({ projectId: projectB.id });
  await new Promise(resolve => setImmediate(resolve));
  renderer.setSelectedProject(projectA.id);
  refresh.resolve([projectA, projectB]);
  await transition;

  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectA.id);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('notification does not select cached project data after its project-list epoch is fenced', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'notification-epoch-a', name: 'Notification Epoch A', status: 'watching', files: [] };
  const projectB = { id: 'notification-epoch-b', name: 'Notification Epoch B', status: 'watching', files: [] };
  const staleRefresh = createDeferred();
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: () => staleRefresh.promise,
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);
  renderer.setupMainProcessListeners();

  const transition = packageTrigger({ projectId: projectB.id });
  await new Promise(resolve => setImmediate(resolve));
  vm.runInContext('projectListReadEpoch += 1', renderer);
  staleRefresh.resolve([projectA]);
  await transition;

  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectA.id);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('notification rejects a joined refresh that was fenced under an older project-list epoch', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'notification-joined-a', name: 'Notification Joined A', status: 'watching', files: [] };
  const projectB = { id: 'notification-joined-b', name: 'Notification Joined B', status: 'watching', files: [] };
  const staleRefresh = createDeferred();
  const handlers = {};
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: () => staleRefresh.promise,
    onFilesUpdated: handler => { handlers.files = handler; },
    onProjectUpdated: handler => { handlers.project = handler; },
    onPendingFilesUpdated: handler => { handlers.pending = handler; },
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);
  renderer.setupMainProcessListeners();

  const backgroundRefresh = handlers.files({ projectId: projectA.id });
  vm.runInContext('projectListReadEpoch += 1', renderer);
  const transition = packageTrigger({ projectId: projectB.id });
  staleRefresh.resolve([projectA]);
  await backgroundRefresh;
  await transition;

  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectA.id);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('notification-driven project switching does not replace an active success modal', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = { id: 'notification-success-a', name: 'Notification Success A', status: 'watching', files: [] };
  const projectB = { id: 'notification-success-b', name: 'Notification Success B', status: 'watching', files: [] };
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [projectA],
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
    packageReviewOpener = document.querySelector('#btn-package');
  `, renderer);
  renderer.showPackageSuccessModal();
  renderer.setupMainProcessListeners();

  await packageTrigger({ projectId: projectB.id });

  assert.equal(elements['modal-success'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), projectA.id);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
});

test('older Existing Assets completion cannot dismiss a newer A modal after A-B-A re-entry', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'decision-reentry-a',
    name: 'Decision Reentry A',
    status: 'watching',
    files: [{ name: 'A.png', path: '/synthetic/A.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null },
  };
  const projectB = { ...projectA, id: 'decision-reentry-b', name: 'Decision Reentry B' };
  const oldDecision = createDeferred();
  const newDecision = createDeferred();
  let decisionCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async projectId => ({
      projectId,
      files: projectId === projectA.id ? projectA.files : projectB.files,
      pendingFiles: [],
    }),
    setExistingAssetsDecision: async () => {
      decisionCalls += 1;
      return (decisionCalls === 1 ? oldDecision : newDecision).promise;
    },
    getProjects: async () => [projectA, projectB],
  } });
  renderer.testProjects = [projectA, projectB];
  vm.runInContext(`
    state.projects = testProjects;
    state.selectedProjectId = testProjects[0].id;
  `, renderer);
  renderer.setupEventListeners();

  await renderer.showExistingAssetsDecisionModal(projectA);
  const pendingOldDecision = renderer.submitExistingAssetsDecision('include');
  await new Promise(resolve => setImmediate(resolve));
  renderer.setSelectedProject(projectB.id);
  renderer.setSelectedProject(projectA.id);
  await renderer.showExistingAssetsDecisionModal(projectA);
  assert.equal(elements['btn-skip-existing-assets'].disabled, false);
  elements['btn-skip-existing-assets'].click();
  await new Promise(resolve => setImmediate(resolve));

  oldDecision.resolve({ success: true });
  assert.equal(await pendingOldDecision, false);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), projectA.id);

  newDecision.resolve({ success: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('superseded Existing Assets callback releases its hidden lease before close and reopen', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'decision-superseded-lease',
    name: 'Superseded Lease',
    status: 'watching',
    files: [{ name: 'Current.png', path: '/synthetic/Current.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null },
  };
  const delayedWorkspace = createDeferred();
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async () => delayedWorkspace.promise,
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);

  const staleModal = renderer.showExistingAssetsDecisionModal(project, 0);
  await new Promise(resolve => setImmediate(resolve));
  vm.runInContext('packageReviewRequestId += 1', renderer);
  delayedWorkspace.resolve({
    projectId: project.id,
    files: project.files,
    pendingFiles: [],
  });

  assert.equal(await staleModal, false);
  assert.equal(vm.runInContext('activeModalLease', renderer), null);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);

  assert.equal(await renderer.showExistingAssetsDecisionModal(project), true);
  const reopenedLease = vm.runInContext('activeModalLease', renderer);
  assert.equal(reopenedLease.id, 'modal-existing-assets');
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  renderer.hideExistingAssetsDecisionModal();
  assert.equal(vm.runInContext('activeModalLease', renderer), null);
});

test('distinct Figma source identities keep same-name Working Files separate', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'same-name-figma-sources',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ status: 'tracked' }, { status: 'tracked' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [
    {
      name: 'Campaign_A.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign',
      figmaSourceIdentity: 'opaque-figma-source-a', projectRole: 'asset', assetOrigin: 'added',
      visualIdentity: 'figma-asset-a', visualRevision: 'figma-a-r1',
    },
    {
      name: 'Campaign_B.png', ext: '.png', appFamily: 'figma', sourceName: 'campaign',
      figmaSourceIdentity: 'opaque-figma-source-b', projectRole: 'asset', assetOrigin: 'added',
      visualIdentity: 'figma-asset-b', visualRevision: 'figma-b-r1',
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  const workingFiles = elements['project-file-list'].children;
  assert.equal(workingFiles.length, 2);
  assert.equal(vm.runInContext('state.assetReviewLogicalItems.working.length', renderer), 2);
  assert.equal(new Set(workingFiles.map(row => row.dataset.renderKey)).size, 2);
  assert.equal(getElementTreeText(elements['project-file-list']).match(/Figma · Current Page/g).length, 2);
});

test('authoritative tracked Figma source projection merges mixed materialized rows without raw keys', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'mixed-figma-source-projection',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ key: 'PRIVATE_FILE_A' }, { key: 'PRIVATE_FILE_B' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Campaign A', figmaSourceIdentity: 'opaque-source-a' },
      { displayName: 'Campaign B', figmaSourceIdentity: 'opaque-source-b' },
    ],
  }, [{
    name: 'Campaign_A.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign A',
    figmaSourceIdentity: 'opaque-source-a', projectRole: 'asset', assetOrigin: 'added',
    visualIdentity: 'figma-asset-a', visualRevision: 'figma-a-r1',
  }]);

  const workingFiles = elements['project-file-list'].children;
  assert.equal(workingFiles.length, 2);
  assert.equal(getElementTreeText(elements['project-file-list']).includes('Campaign B'), true);
  assert.equal([...workingFiles].every(row => !row.dataset.renderKey.includes('PRIVATE_FILE_')), true);
});

test('mixed keyed and keyless tracked Figma sources consume keyless labels independently', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'mixed-keyed-keyless-figma-sources',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ key: 'PRIVATE_FILE_A' }, { key: null }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Campaign A', figmaSourceIdentity: 'opaque-source-a' },
      { figmaSourceIdentity: null },
    ],
  }, [{
    name: 'Campaign_A.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign A',
    figmaSourceIdentity: 'opaque-source-a', projectRole: 'asset', assetOrigin: 'added',
    visualIdentity: 'figma-asset-a', visualRevision: 'figma-a-r1',
  }, {
    name: 'Legacy_Campaign.png', ext: '.png', appFamily: 'figma', sourceName: 'Legacy Campaign',
    projectRole: 'asset', assetOrigin: 'added', visualIdentity: 'figma-legacy', visualRevision: 'figma-l-r1',
  }]);

  assert.equal(getElementTreeText(elements['project-file-list']).includes('Legacy Campaign'), true);
});

test('keyless same-name Figma sources remain separate without synthetic display-name identity', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'keyless-same-name-figma-sources',
    figmaScopeMode: 'current-page',
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const files = [
    { name: 'Campaign_A.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign', projectRole: 'asset', assetOrigin: 'added' },
    { name: 'Campaign_B.png', ext: '.png', appFamily: 'figma', sourceName: 'campaign', projectRole: 'asset', assetOrigin: 'added' },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  const workingFiles = elements['project-file-list'].children;
  assert.equal(workingFiles.length, 2);
  assert.equal([...workingFiles].some(row => String(row.dataset.renderKey).includes('name:')), false);
});

test('Added list tears down populated state, preserves its empty message through filters, and repopulates once', async () => {
  const populated = createUiSmoothnessFixture({ assetCount: 30 });
  const empty = cloneTestValue(populated);
  empty.workspace.files = empty.workspace.files.filter(file => file.projectRole === 'source' || file.assetOrigin === 'existing');
  let current = populated;
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: { getAssetWorkspace: async () => current.workspace } });
  renderer.testProject = populated.project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  await renderer.renderFiles();
  const list = elements['added-assets-list'];
  assert.equal(list.listeners.scroll.length, 1);
  current = empty;
  await renderer.renderFiles();
  const placeholder = list.children[0];
  assert.equal(placeholder.className, 'asset-panel-empty');
  assert.equal(placeholder.textContent, 'No added assets.');
  assert.equal(list.__assetReviewVirtualState, undefined);
  assert.equal(list.style.height, '');
  assert.equal(list.style['--asset-review-logical-height'], undefined);
  assert.equal(list.classList.contains('asset-virtual-list'), false);
  assert.equal(list.listeners.scroll.length, 0);
  vm.runInContext("state.assetReviewQuery = 'missing'; state.assetReviewFilter = 'added';", renderer);
  renderer.applyAssetReviewFilter();
  list.dispatchEvent({ type: 'scroll' });
  assert.deepEqual(list.children, [placeholder]);
  assert.equal(placeholder.classList.contains('filtered-out'), false);
  vm.runInContext("state.assetReviewQuery = ''; state.assetReviewFilter = 'all';", renderer);
  current = populated;
  await renderer.renderFiles();
  assert.equal(list.listeners.scroll.length, 1);
  assert.equal(list.style.height, `${23 * 58}px`);
  assert.ok(list.children.every(row => row.className !== 'asset-panel-empty'));
});

test('anonymous duplicate records retain object binding across windows and filters without guessing replacement identity', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document);
  const files = Array.from({ length: 80 }, (_, index) => ({
    name: 'Duplicate.png', ext: '.png', projectRole: 'asset', assetOrigin: 'added',
    sourceName: `Source_${String(index).padStart(3, '0')}.ai`,
  }));
  const project = { id: 'anonymous-records', files, pendingFiles: [], excludedAssetKeys: [] };
  renderer.renderAssetWorkspace(project, {}, files);
  const list = elements['added-assets-list'];
  list.clientHeight = 348;
  const original = list.children[8];
  const originalKey = original.dataset.renderKey;
  const keys = files.map(file => renderer.getRendererItemKey(file));
  assert.equal(new Set(keys).size, files.length);
  assert.ok(keys.every(key => !key.includes('Duplicate') && !key.includes('Source_')));
  list.scrollTop = 12 * 58;
  list.dispatchEvent({ type: 'scroll' });
  assert.equal(list.children.find(row => row.dataset.renderKey === originalKey), original);
  original.click();
  vm.runInContext("state.assetReviewQuery = 'Source_008';", renderer);
  renderer.applyAssetReviewFilter();
  assert.equal(list.children[0], original);
  assert.equal(original.style.top, '0px');
  assert.equal(original.getAttribute('aria-selected'), 'true');
  vm.runInContext("state.assetReviewQuery = '';", renderer);
  renderer.applyAssetReviewFilter();
  for (let offset = 0; offset < files.length; offset += 6) {
    list.scrollTop = offset * 58;
    list.dispatchEvent({ type: 'scroll' });
    assert.ok(list.children.length > 0 && list.children.length <= 36);
    for (const row of list.children) assert.equal(row.dataset.renderKey, keys[Number(row.dataset.assetIndex)]);
  }
  const replacement = files.map(file => ({ ...file }));
  renderer.renderAssetWorkspace(project, {}, replacement);
  assert.ok(list.children.every(row => !keys.includes(row.dataset.renderKey)));
  assert.ok(list.children.every(row => row.getAttribute('aria-selected') === 'false'));
  renderer.renderAssetWorkspace({ ...project, id: 'anonymous-project-b' }, {}, files);
  assert.equal(vm.runInContext('state.assetReviewSelectedKey', renderer), null);
  assert.ok(list.children.every(row => row.getAttribute('aria-selected') === 'false'));
});

test('Needs Review filters reuse the composed anonymous records and keep positional selection consistent', async () => {
  const fixture = createUiSmoothnessFixture({ assetCount: 7 });
  fixture.project.pendingFiles = Array.from({ length: 50 }, (_, index) => ({
    name: 'Duplicate pending.png', ext: '.png', captureState: 'pending',
    captureEvidence: { appFamily: 'illustrator' },
    path: `/synthetic/pending-${index}.png`,
  }));
  fixture.workspace.pendingFiles = fixture.project.pendingFiles.map((file, sourceIndex) => ({
    name: file.name, ext: file.ext, sourceIndex, sourceName: `Pending_${sourceIndex}.ai`,
  }));
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: { getAssetWorkspace: async () => fixture.workspace } });
  renderer.testProject = fixture.project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  await renderer.renderFiles();
  const list = elements['pending-file-list'];
  assert.equal(vm.runInContext('state.assetReviewLogicalItems.missing', renderer), list.__assetReviewAllItems);
  list.scrollTop = 40 * 58;
  list.dispatchEvent({ type: 'scroll' });
  const row = list.children.find(item => item.dataset.assetIndex === '40');
  assert.ok(row);
  row.click();
  vm.runInContext("state.assetReviewFilter = 'missing'; state.assetReviewQuery = 'Pending_40.ai';", renderer);
  renderer.applyAssetReviewFilter();
  assert.deepEqual(list.children, [row]);
  assert.equal(row.style.top, '0px');
  assert.equal(row.getAttribute('aria-posinset'), '1');
  assert.equal(row.getAttribute('aria-setsize'), '1');
  assert.equal(row.getAttribute('aria-selected'), 'true');
  assert.match(getElementTreeText(row), /Duplicate pending/);
});

test('native file icons and image thumbnails stay sharp without cropped previews', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

  assert.match(css, /\.file-visual\.is-thumbnail\s+\.file-visual-image\s*\{(?=[^}]*box-sizing:\s*border-box;)(?=[^}]*object-fit:\s*contain;)(?=[^}]*padding:\s*6px;)[^}]*\}/);
  assert.match(css, /\.file-visual\.is-icon\s+\.file-visual-image\s*\{(?=[^}]*width:\s*min\(32px, 68%\);)(?=[^}]*height:\s*min\(32px, 68%\);)(?=[^}]*object-fit:\s*contain;)[^}]*\}/);
});

test('file visual acquisition deduplicates in flight work, caps concurrency, and evicts old cache entries', async () => {
  const deferred = [];
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: async (projectId, identity) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return await new Promise(resolve => deferred.push(() => {
        active -= 1;
        resolve({ kind: 'fallback', projectId, identity });
      }));
    },
  } });

  const duplicateA = renderer.requestFileVisual('visual-project', 'shared-identity', 'shared-revision');
  const duplicateB = renderer.requestFileVisual('visual-project', 'shared-identity', 'shared-revision');
  const requests = [duplicateA, duplicateB];
  for (let index = 0; index < 11; index += 1) {
    requests.push(renderer.requestFileVisual('visual-project', `identity-${index}`, `revision-${index}`));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 4);
  while (deferred.length || active > 0) {
    const batch = deferred.splice(0);
    batch.forEach(resolve => resolve());
    await new Promise(resolve => setImmediate(resolve));
  }
  await Promise.all(requests);
  assert.equal(maxActive, 4);
  assert.equal(calls, 12);
  await renderer.requestFileVisual('visual-project', 'shared-identity', 'shared-revision');
  assert.equal(calls, 12);

  let evictionCalls = 0;
  const evictionRenderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: async () => {
      evictionCalls += 1;
      return { kind: 'fallback' };
    },
  } });
  for (let index = 0; index < 97; index += 1) {
    await evictionRenderer.requestFileVisual('eviction-project', `identity-${index}`, `revision-${index}`);
  }
  const beforeRevisit = vm.runInContext('fileVisualCache.size', evictionRenderer);
  assert.equal(beforeRevisit, 96);
  assert.equal(evictionCalls, 97);
  await evictionRenderer.requestFileVisual('eviction-project', 'identity-0', 'revision-0');
  assert.equal(evictionCalls, 98);
  assert.equal(vm.runInContext('fileVisualCache.size', evictionRenderer), 96);
});

test('file visual queue stays bounded and cancels stale queued work on project switch', async () => {
  const deferred = [];
  const calls = [];
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: (projectId, identity) => {
      calls.push([projectId, identity]);
      return new Promise(resolve => deferred.push(resolve));
    },
  } });
  renderer.setActiveFileVisualProject('old-project');
  const requests = [];
  for (let index = 0; index < 140; index += 1) {
    requests.push(renderer.requestFileVisual('old-project', `old-${index}`, `old-revision-${index}`));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(vm.runInContext('fileVisualActiveRequests', renderer), 4);
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 128);
  assert.equal(vm.runInContext('fileVisualDeferred.size', renderer), 8);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 140);

  renderer.setActiveFileVisualProject('new-project');
  const selectedRequest = renderer.requestFileVisual('new-project', 'selected', 'selected-revision');
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 1);
  deferred.shift()({ kind: 'fallback' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['new-project', 'selected']);

  while (deferred.length) deferred.shift()({ kind: 'fallback' });
  await new Promise(resolve => setImmediate(resolve));
  while (deferred.length) deferred.shift()({ kind: 'fallback' });
  await Promise.all([...requests, selectedRequest]);
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 0);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 0);
  assert.equal(vm.runInContext('fileVisualActiveRequests', renderer), 0);
});

test('file visual demand stays bounded while every required visible preview eventually loads', async () => {
  const pngData = `data:image/png;base64,${Buffer.from('visible').toString('base64')}`;
  const pending = [];
  const calls = [];
  let active = 0;
  let maxActive = 0;
  let maxQueue = 0;
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: (projectId, identity) => {
      calls.push([projectId, identity]);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise(resolve => pending.push({ identity, resolve }));
    },
  } });
  renderer.setActiveFileVisualProject('stress-project');

  const requests = [];
  for (let index = 0; index < 500; index += 1) {
    requests.push(renderer.requestFileVisual(
      'stress-project',
      `asset-${index}`,
      `revision-${index}`,
      10
    ));
  }
  const observeBounds = () => {
    maxQueue = Math.max(maxQueue, vm.runInContext('fileVisualQueue.length', renderer));
    assert.ok(vm.runInContext('fileVisualQueue.length', renderer) <= 128);
    assert.ok(vm.runInContext('fileVisualActiveRequests', renderer) <= 4);
    assert.ok(vm.runInContext('fileVisualInFlight.size', renderer) <= 501);
  };
  await new Promise(resolve => setImmediate(resolve));
  observeBounds();
  assert.equal(calls.length, 4);
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 128);
  assert.equal(vm.runInContext('fileVisualDeferred.size', renderer), 368);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 500);

  const duplicateRequests = [
    renderer.requestFileVisual('stress-project', 'asset-499', 'revision-499', 10),
    renderer.requestFileVisual('stress-project', 'asset-499', 'revision-499', 0),
  ];
  const visibleRequest = renderer.requestFileVisual(
    'stress-project',
    'visible-required',
    'visible-required-revision',
    0
  );
  await new Promise(resolve => setImmediate(resolve));
  observeBounds();
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 128);
  assert.equal(vm.runInContext('fileVisualDeferred.size', renderer), 369);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 501);
  assert.equal(duplicateRequests[0], duplicateRequests[1]);

  const first = pending.shift();
  active -= 1;
  first.resolve({ kind: 'fallback' });
  await new Promise(resolve => setImmediate(resolve));
  observeBounds();
  assert.deepEqual(calls[4], ['stress-project', 'visible-required']);

  while (calls.length < 501 || pending.length > 0) {
    const batch = pending.splice(0);
    batch.forEach(({ identity, resolve }) => {
      active -= 1;
      resolve(identity === 'visible-required' ? { kind: 'thumbnail', dataUrl: pngData } : { kind: 'fallback' });
    });
    await new Promise(resolve => setImmediate(resolve));
    observeBounds();
  }

  const results = await Promise.all([...requests, ...duplicateRequests, visibleRequest]);
  assert.equal(results.at(-1).kind, 'thumbnail');
  assert.equal(calls.length, 501);
  assert.equal(maxActive, 4);
  assert.ok(maxQueue <= 128);
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 0);
  assert.equal(vm.runInContext('fileVisualDeferred.size', renderer), 0);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 0);
});

test('stale file visual results are rejected after project invalidation', async () => {
  const pngData = `data:image/png;base64,${Buffer.from('stale').toString('base64')}`;
  const stale = createDeferred();
  let calls = 0;
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: () => {
      calls += 1;
      return calls === 1 ? stale.promise : { kind: 'thumbnail', dataUrl: pngData };
    },
  } });
  const file = {
    name: 'Stale.png',
    ext: '.png',
    visualIdentity: 'stale-identity',
    visualRevision: 'stale-revision',
  };
  const staleContainer = renderer.createFileVisual('stale-project', file);
  await new Promise(resolve => setImmediate(resolve));
  renderer.invalidateFileVisualProject('stale-project');
  stale.resolve({ kind: 'thumbnail', dataUrl: pngData });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(staleContainer.classList.contains('is-thumbnail'), false);
  assert.equal(staleContainer.children.length, 1);

  const freshContainer = renderer.createFileVisual('stale-project', {
    ...file,
    visualRevision: 'fresh-revision',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(freshContainer.classList.contains('is-thumbnail'), true);
  assert.equal(calls, 2);
});

test('Added Assets empty-state copy updates in both directions without replacing unrelated rows', () => {
  const { document, elements } = createInteractiveRendererDom();
  const existing = {
    name: 'Existing.png',
    ext: '.png',
    assetOrigin: 'existing',
    projectRole: 'asset',
    visualIdentity: 'existing-stable',
    visualRevision: 'existing-revision',
  };
  const project = {
    id: 'empty-state-variants',
    name: 'Empty State Variants',
    files: [existing],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, { hasActiveCandidates: false }, project.files);
  const firstEmpty = elements['added-assets-list'].children[0];
  const existingRow = elements['existing-assets-list'].children[0];
  assert.equal(getElementTreeText(firstEmpty), 'No added assets.');

  renderer.renderAssetWorkspace(project, { hasActiveCandidates: true }, project.files);
  const activeEmpty = elements['added-assets-list'].children[0];
  assert.notEqual(activeEmpty, firstEmpty);
  assert.equal(getElementTreeText(activeEmpty), 'No package-ready assets.');
  assert.equal(elements['existing-assets-list'].children[0], existingRow);

  renderer.renderAssetWorkspace(project, { hasActiveCandidates: false }, project.files);
  const restoredEmpty = elements['added-assets-list'].children[0];
  assert.notEqual(restoredEmpty, activeEmpty);
  assert.equal(getElementTreeText(restoredEmpty), 'No added assets.');
  assert.equal(elements['existing-assets-list'].children[0], existingRow);
});

test('file visual scheduler releases slots after synchronous bridge failures', async () => {
  let calls = 0;
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: () => {
      calls += 1;
      if (calls === 1) throw new Error('synthetic synchronous bridge failure');
      return { kind: 'fallback' };
    },
  } });
  renderer.setActiveFileVisualProject('sync-project');
  assert.equal(
    (await renderer.requestFileVisual('sync-project', 'first', 'first-revision')).kind,
    'fallback'
  );
  assert.equal(
    (await renderer.requestFileVisual('sync-project', 'second', 'second-revision')).kind,
    'fallback'
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(vm.runInContext('fileVisualActiveRequests', renderer), 0);
  assert.equal(vm.runInContext('fileVisualQueue.length', renderer), 0);
  assert.equal(vm.runInContext('fileVisualInFlight.size', renderer), 0);
});

test('file visual cache keys source revisions and invalidation clears the current project cache', async () => {
  let calls = 0;
  const renderer = loadRendererHelpers(createDocumentStub(), { crate: {
    getFileVisual: async () => {
      calls += 1;
      return { kind: 'fallback' };
    },
  } });
  renderer.setActiveFileVisualProject('revision-project');
  await renderer.requestFileVisual('revision-project', 'same-file', 'revision-one');
  await renderer.requestFileVisual('revision-project', 'same-file', 'revision-one');
  assert.equal(calls, 1);
  await renderer.requestFileVisual('revision-project', 'same-file', 'revision-two');
  assert.equal(calls, 2);
  renderer.invalidateFileVisualProject('revision-project');
  await renderer.requestFileVisual('revision-project', 'same-file', 'revision-two');
  assert.equal(calls, 3);
});

test('explicit PDF baseline source is protected while a linked PDF remains removable', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'pdf-source-presentation' };
  const files = [
    {
      name: 'Project Brief.pdf', ext: '.pdf', projectRole: 'asset', assetOrigin: 'added',
      protectedSource: true, visualIdentity: 'pdf-source-identity', visualRevision: 'pdf-source-revision',
    },
    {
      name: 'Linked Reference.pdf', ext: '.pdf', projectRole: 'asset', assetOrigin: 'existing',
      protectedSource: false, visualIdentity: 'pdf-linked-identity', visualRevision: 'pdf-linked-revision',
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderAssetWorkspace(project, {}, files);

  assert.equal(elements['project-file-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['project-file-list'].children[0]).includes('Project Brief.pdf'), true);
  assert.equal(elements['project-file-list'].children[0].children.some(child => child.tagName === 'BUTTON'), false);
  assert.equal(elements['existing-assets-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['existing-assets-list'].children[0]).includes('Linked Reference.pdf'), true);
  assert.equal(elements['existing-assets-list'].children[0].children.some(child => child.tagName === 'BUTTON'), true);
});

test('Package Review uses the same project-owned visual identity without rendering private paths', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const pngData = `data:image/png;base64,${Buffer.from('review').toString('base64')}`;
  const project = {
    id: 'review-visual-project',
    name: 'Review Visuals',
    files: [{ name: 'Review.ai', path: 'stable-review-identity' }],
  };
  const renderer = loadRendererHelpers(document, { crate: {
    getFileVisual: async (projectId, identity, revision) => {
      assert.equal(projectId, project.id);
      assert.equal(identity, 'stable-review-identity');
      assert.equal(revision, 'stable-review-revision');
      return { kind: 'icon', dataUrl: pngData };
    },
  } });

  renderer.renderPackageReview(project, {
    projectId: project.id,
    token: '00000000-0000-4000-8000-000000000111',
    materializable: true,
    files: [{
      name: 'Review.ai', ext: '.ai', visualIdentity: 'stable-review-identity', visualRevision: 'stable-review-revision',
      projectRole: 'source', assetOrigin: 'added', appFamily: 'illustrator', status: 'ready',
    }],
  });
  await new Promise(resolve => setImmediate(resolve));

  const item = elements['modal-file-list'].children[0];
  assert.equal(item.children[0].classList.contains('is-icon'), true);
  assert.equal(getElementTreeText(item).includes('/synthetic/'), false);
  assert.equal(item.children[1].textContent, 'Review.ai');
  const summary = getElementTreeText(elements['package-review-summary-list']);
  assert.equal(summary.includes('Working files 1'), true);
  assert.equal(summary.includes('Existing assets 0'), true);
  assert.equal(summary.includes('Added while working 0'), true);
  assert.equal(summary.includes('Needs Review 0'), true);
});

test('Package Review shows privacy-safe source context for visual assets', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'review-source-context', name: 'Source Context', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderPackageReview(project, {
    projectId: project.id,
    token: '00000000-0000-4000-8000-000000000112',
    materializable: true,
    files: [{
      name: 'campaign-hero.jpg', ext: '.jpg', appFamily: 'illustrator', sourceName: 'Brand-System.ai',
      projectRole: 'asset', assetOrigin: 'existing', status: 'ready',
    }],
  });

  const reviewText = getElementTreeText(elements['modal-file-list']);
  assert.equal(reviewText.includes('Illustrator · Brand-System.ai'), true);
  assert.equal(reviewText.includes('/Users/'), false);
});

test('Package Review shows authoritative file-type destinations and the saved organization mode', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'review-organized-destinations', name: 'Organized Review', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderPackageReview(project, {
    projectId: project.id,
    token: '00000000-0000-4000-8000-000000000114',
    materializable: true,
    planSummary: { outputLayoutMode: 'by-extension-v1' },
    files: [
      { name: 'Brand.ai', ext: '.ai', packageFolder: 'AI', projectRole: 'source', status: 'ready' },
      { name: 'Logo.png', ext: '.png', packageFolder: 'PNG', projectRole: 'asset', status: 'ready' },
    ],
  });

  const reviewText = getElementTreeText(elements['modal-file-list']);
  assert.equal(reviewText.includes('AI folder'), true);
  assert.equal(reviewText.includes('PNG folder'), true);
  assert.equal(elements['toggle-package-review-folders'].checked, true);
  assert.equal(elements['toggle-package-folders'].checked, true);
  assert.equal(elements['package-review-organization-status'].textContent, 'Folders by file type');
  assert.equal(reviewText.includes('/Users/'), false);
});

test('changing Package Review organization refreshes authority before packaging', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const calls = [];
  const project = { id: 'review-layout-refresh', name: 'Layout Refresh', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {
    updateSetting: async (key, value) => {
      calls.push(['setting', key, value]);
      return { namingTemplate: '{Project}_{Date}', packageOutputLayoutMode: value };
    },
    preparePackageReview: async projectId => {
      calls.push(['review', projectId]);
      return {
        token: '00000000-0000-4000-8000-000000000115',
        projectId: project.id,
        materializable: true,
        planSummary: { outputLayoutMode: 'by-extension-v1' },
        files: [{
          name: 'Layout.ai', ext: '.ai', packageFolder: 'AI', projectRole: 'source', status: 'ready',
        }],
      };
    },
    getProjects: async () => [project],
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}', packageOutputLayoutMode: 'flat' };
    state.packageReviewToken = '00000000-0000-4000-8000-000000000099';
  `, renderer);

  await renderer.updatePackageOutputLayoutMode(true, { refreshReview: true });

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['setting', 'packageOutputLayoutMode', 'by-extension-v1'],
    ['review', project.id],
  ]);
  assert.equal(
    vm.runInContext('state.packageReviewToken', renderer),
    '00000000-0000-4000-8000-000000000115'
  );
  assert.equal(elements['btn-confirm-package'].disabled, false);
  assert.equal(elements['toggle-package-review-folders'].checked, true);
  assert.equal(elements['package-review-organization-status'].textContent, 'Folders by file type');
  assert.equal(
    elements['modal-package-review-message'].textContent,
    'Package organization changed. Review the updated destinations before packaging.'
  );
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('AI folder'), true);
});

test('failed organization refresh keeps the saved mode but shows the authoritative scan failure', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'review-layout-refresh-failure', name: 'Layout Refresh Failure', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {
    updateSetting: async (key, value) => ({
      namingTemplate: '{Project}_{Date}',
      packageOutputLayoutMode: value,
    }),
    preparePackageReview: async () => ({
      error: 'package_scan_incomplete',
      diagnostics: {
        failurePhase: 'pre-package-discovery',
        phaseElapsedMs: 8001,
        candidateCount: 42,
        xattrResolvedCount: 3,
        metadataFallbackCount: 7,
      },
    }),
    getProjects: async () => [project],
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}', packageOutputLayoutMode: 'flat' };
    state.packageReviewToken = '00000000-0000-4000-8000-000000000116';
  `, renderer);

  await renderer.updatePackageOutputLayoutMode(true, { refreshReview: true });

  const message = elements['modal-package-review-message'].textContent;
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(vm.runInContext('state.settings.packageOutputLayoutMode', renderer), 'by-extension-v1');
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(elements['toggle-package-review-folders'].checked, true);
  assert.match(message, /File checks failed/);
  assert.match(message, /code package_scan_incomplete/);
  assert.match(message, /phase pre-package-discovery/);
  assert.equal(message.includes('Package organization changed'), false);
});

test('Figma rate-limit warning card shows the server retry time when available', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const container = createElementStub();
  container.ownerDocument = document;
  container.append = (...children) => children.forEach(child => container.appendChild(child));
  const retryAt = Date.now() + 90_000;

  renderer.renderFigmaWarningCard(
    container,
    'Figma is temporarily rate limiting this scan.',
    retryAt
  );

  const text = getElementTreeText(container);
  assert.equal(text.includes('Figma rate limiting'), true);
  assert.equal(text.includes('Try again after'), true);
  assert.equal(text.includes('Crate will retry after Figma allows the request.'), false);
});

test('Figma connection warning card distinguishes authentication from file access', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const container = createElementStub();
  container.ownerDocument = document;
  container.append = (...children) => children.forEach(child => container.appendChild(child));

  renderer.renderFigmaWarningCard(
    container,
    'Figma is not connected. Reconnect in Settings. No Figma assets will be captured until the connection is restored.'
  );

  const text = getElementTreeText(container);
  assert.equal(text.includes('Figma connection required'), true);
  assert.equal(text.includes('Reconnect Figma in Settings.'), true);
  assert.equal(text.includes('File cannot be read'), false);
});

test('Figma warning cards use source-backed recovery actions and keep zero-image results informational', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const cases = [
    ['file-access', 'Figma file access required', 'Check access or replace the Figma link, then try again.', 'Blocked'],
    ['scope', 'Figma page or layer link required', 'Use the exact Figma page or layer link, or replace the Figma link, then try again.', 'Blocked'],
    ['too-large', 'Figma file too large to read', 'Crate cannot read Figma files this large yet. Remove this Figma link before packaging, or use a smaller file.', 'Blocked'],
    ['figma-busy', 'Figma did not respond in time', 'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.', 'Blocked'],
    ['unknown', 'Figma scan needs attention', 'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.', 'Blocked'],
    ['informational', 'No exportable Figma assets', 'This page has no exportable image assets.', 'Info'],
  ];

  for (const [category, title, action, status] of cases) {
    const container = createElementStub();
    container.ownerDocument = document;
    container.append = (...children) => children.forEach(child => container.appendChild(child));
    renderer.renderFigmaWarningCard(container, 'A safe Figma warning.', null, category);
    const text = getElementTreeText(container);
    assert.equal(text.includes(title), true);
    assert.equal(text.includes(action), true);
    assert.equal(text.includes(status), true);
  }
});

// PR-7 rounds 5b and 5c (Bryant): a version check Figma refused at connect is
// an informational note with its own texts, never blocked or unreadable.
test('a refused Figma version check shows its own informational texts on every Figma surface', () => {
  const note = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
  const forbidden = [/Blocked/, /Do not package/i, /could not read/i, /couldn't read/i, /not be captured/i, /reads it again soon/i];
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const cardText = (warning, category) => {
    const container = createElementStub();
    container.ownerDocument = document;
    container.append = (...children) => children.forEach(child => container.appendChild(child));
    renderer.renderFigmaWarningCard(container, warning, null, category);
    return getElementTreeText(container);
  };
  // The Figma card: its own heading, the note, Info; no second Scan Now line.
  const card = cardText(note, 'figma-changed');
  assert.equal(card.includes('Figma version not checked'), true);
  assert.equal(card.includes(note), true);
  assert.equal(card.includes('Info'), true);
  assert.equal(card.includes('Figma scan note'), true);
  assert.equal(card.includes('Figma file changed'), false);
  assert.equal(card.includes('Use Scan Now in Settings to read the latest version now.'), false);
  for (const pattern of forbidden) assert.doesNotMatch(card, pattern, `card: ${pattern}`);
  // #384 r2 (F2): the note an older version stored shows as today's note.
  const legacy = cardText("Crate couldn't check this file's version. Use Scan Now to read it.", 'figma-changed');
  assert.equal(legacy.includes('Figma version not checked'), true);
  assert.equal(legacy.includes(note), true, 'the stored legacy note shows the approved wording');
  // An ordinary changed file keeps the shared texts.
  const changed = cardText('Figma file updated. Use Scan Now in Settings to read it.', 'figma-changed');
  assert.equal(changed.includes('Figma file changed'), true);
  assert.equal(changed.includes('Use Scan Now in Settings to read the latest version now.'), true);
  // Package Review's Figma line: the note alone.
  const project = warning => ({ figmaSession: { warnings: [warning], trackedFiles: [{ failureCategory: 'figma-changed', readDeferredReason: 'low-seat', warning }] } });
  assert.equal(renderer.getProjectFigmaFailureCategory(project(note)), 'figma-changed');
  assert.equal(renderer.getPackageReviewFigmaWarningLine(project(note)), note);
  assert.equal(
    renderer.getPackageReviewFigmaWarningLine(project('Figma file updated. Use Scan Now in Settings to read it.')),
    'Figma file updated. Use Scan Now in Settings to read it. Use Scan Now in Settings to read the latest version now.'
  );
  // A real failure keeps its blocked texts.
  const blocked = cardText('Crate could not read this Figma file. No Figma assets from this file will be captured in this scan.', 'file-access');
  assert.equal(blocked.includes('Blocked'), true);
  assert.equal(blocked.includes('Do not package yet'), true);
});

test('Figma source rows: a refused version check shows "Version not checked"; an ordinary change still shows "Changed"; a failure stays Blocked', () => {
  const note = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'figma-version-not-checked-rows',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'PRIVATE_V' }, { key: 'PRIVATE_W' }, { key: 'PRIVATE_X' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Unchecked File', figmaSourceIdentity: 'opaque-v', figmaScanStatus: 'waiting', figmaScanNote: 'version-not-checked' },
      { displayName: 'Changed File', figmaSourceIdentity: 'opaque-w', figmaScanStatus: 'waiting' },
      { displayName: 'Failed File', figmaSourceIdentity: 'opaque-x', figmaScanStatus: 'blocked' },
    ],
  }, []);
  const rows = [...elements['project-file-list'].children];
  const badgeOf = name => {
    const row = rows.find(item => getElementTreeText(item).includes(name));
    assert.ok(row, `${name} row is rendered`);
    const findBadge = node => {
      if (!node) return null;
      if (String(node.className || '').includes('file-status-badge')) return node;
      for (const child of node.children || []) {
        const found = findBadge(child);
        if (found) return found;
      }
      return null;
    };
    const badge = findBadge(row);
    assert.ok(badge, `${name} has a status badge`);
    return { label: badge.textContent, title: badge.title };
  };
  assert.deepEqual(badgeOf('Unchecked File'), { label: 'Version not checked', title: note });
  assert.deepEqual(badgeOf('Changed File'), { label: 'Changed', title: 'This Figma file changed. Use Scan Now in Settings to read it.' });
  assert.equal(badgeOf('Failed File').label, 'Blocked');
  assert.equal(rows.every(row => !String(row.dataset.renderKey).includes('PRIVATE_')), true);
});

// #384 Route B r2 (C2 and C4, approved by Bryant).  Written in the r2
// writer rounds, not run there.  On a watching project the "Changed" tooltip
// points to Scan Now (C2); a paused one says how to read it from there
// (C2-p, approved 2026-12-06).  A file Crate has never read gets the
// heading "Figma file not scanned" with no action line (C4); an ordinary
// change keeps the shared texts.
test('#384 r2 C2: a watching project\'s "Changed" tooltip points to Scan Now; a paused one says to package or Start Watching', () => {
  const titleFor = (status) => {
    const { document, elements } = createInteractiveRendererDom();
    const project = {
      id: `figma-r2-c2-${status || 'none'}`,
      ...(status ? { status } : {}),
      figmaScopeMode: 'entire-file',
      figmaTrackedFiles: [{ key: 'PRIVATE_C2' }],
      files: [],
      pendingFiles: [],
      excludedAssetKeys: [],
    };
    const renderer = loadRendererHelpers(document, { crate: {} });
    renderer.renderAssetWorkspace(project, {
      trackedFigmaFiles: [{ displayName: 'Changed File', figmaSourceIdentity: 'opaque-c2', figmaScanStatus: 'waiting' }],
    }, []);
    const rows = [...elements['project-file-list'].children];
    const row = rows.find(item => getElementTreeText(item).includes('Changed File'));
    assert.ok(row, 'the row is rendered');
    const findBadge = node => {
      if (!node) return null;
      if (String(node.className || '').includes('file-status-badge')) return node;
      for (const child of node.children || []) {
        const found = findBadge(child);
        if (found) return found;
      }
      return null;
    };
    const badge = findBadge(row);
    assert.ok(badge, 'the row has a status badge');
    assert.equal(badge.textContent, 'Changed');
    return badge.title;
  };
  assert.equal(titleFor('watching'), 'This Figma file changed. Use Scan Now in Settings to read it.');
  assert.equal(titleFor('paused'), 'This Figma file changed. Package the project, or click Start Watching and use Scan Now in Settings.');
  assert.equal(titleFor(null), 'This Figma file changed. Use Scan Now in Settings to read it.', 'no status: the watching text');
});

test('#384 r2 C4: a never-read Figma file has the heading "Figma file not scanned" and no action line', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const cardText = (warning, category) => {
    const container = createElementStub();
    container.ownerDocument = document;
    container.append = (...children) => children.forEach(child => container.appendChild(child));
    renderer.renderFigmaWarningCard(container, warning, null, category);
    return getElementTreeText(container);
  };
  for (const warning of [
    'Use Scan Now in Settings to read this Figma file.',
    "Use Scan Now in Settings to read this Figma file; this file's Figma plan allows only a few full reads a month.",
    'To read this Figma file, package the project, or click Start Watching and use Scan Now in Settings.',
  ]) {
    const card = cardText(warning, 'figma-changed');
    assert.equal(card.includes('Figma file not scanned'), true, warning);
    assert.equal(card.includes(warning), true, 'the row text is the body');
    assert.equal(card.includes('Figma file changed'), false);
    assert.equal(card.includes('Use Scan Now in Settings to read the latest version now.'), false, 'no action line');
  }
  // Controls: an ordinary change and a refused version check keep theirs.
  const changed = cardText('Figma file updated. Use Scan Now in Settings to read it.', 'figma-changed');
  assert.equal(changed.includes('Figma file changed'), true);
  assert.equal(changed.includes('Figma file not scanned'), false);
  const refused = cardText("Crate couldn't check this file's version. Use Scan Now to read it.", 'figma-changed');
  assert.equal(refused.includes('Figma version not checked'), true);
  assert.equal(refused.includes('Figma file not scanned'), false);
});

// #384 Route B r2 held copy A, B, C, D, E and F2 (approved by Bryant,
// 2026-12-06).  Written in the copy round, not run there.  Settings' Scan
// Now skips a project that is not watching, so its texts say to package or
// Start Watching; a watching project, or no project context, keeps the
// Scan Now texts.
const R2_PAUSED_READ = 'Package the project, or click Start Watching and use Scan Now in Settings.';
const r2Project = status => ({ id: `figma-r2-copy-${status}`, status });
const r2CardText = (renderer, document, warning, category, project) => {
  const container = createElementStub();
  container.ownerDocument = document;
  container.append = (...children) => children.forEach(child => container.appendChild(child));
  renderer.renderFigmaWarningCard(container, warning, null, category, project);
  return getElementTreeText(container);
};

test('Focus fix: the stored "Figma file updated" note names the clickable Changed label on a watching project\'s card only', () => {
  const stored = 'Figma file updated. Use Scan Now in Settings to read it.';
  const storedCapped = "Figma file updated. Use Scan Now in Settings to read it; this file's Figma plan allows only a few full reads a month.";
  const project = ({ status = 'watching', warning = stored, row = {} } = {}) => ({
    id: 'focus-fix-note',
    status,
    figmaSession: { warnings: [warning], trackedFiles: [{
      failureCategory: 'figma-changed', readDeferredReason: 'low-seat', fileFetchStatus: 'success', warning, ...row,
    }] },
  });
  const document = createDocumentStub();
  const clickable = loadRendererHelpers(document, { crate: { scanFigmaProject: async () => ({ success: true }) } });
  const card = (renderer, item) => r2CardText(renderer, document, getFigmaWarningFor(item), 'figma-changed', item);
  const getFigmaWarningFor = item => item.figmaSession.warnings[0];

  // A watching project whose file shows a clickable "Changed": the card's
  // note points to that label; the stored text is unchanged.
  const watching = project();
  const shown = card(clickable, watching);
  assert.equal(shown.includes('Figma file updated. Click Changed to read it.'), true, shown);
  assert.equal(shown.includes(stored), false);
  assert.equal(watching.figmaSession.trackedFiles[0].warning, stored, 'the stored note is not rewritten');
  // The plan or seat ending is kept.
  const capped = card(clickable, project({ warning: storedCapped }));
  assert.equal(capped.includes("Figma file updated. Click Changed to read it; this file's Figma plan allows only a few full reads a month."), true, capped);

  // Not appropriate: the note keeps its stored text.
  const unchanged = [
    ['paused', clickable, project({ status: 'paused' })],
    ['no inline scan', loadRendererHelpers(document, { crate: {} }), project()],
    ['a failed read (Blocked)', clickable, project({ row: { fileFetchStatus: 'failed' } })],
    ['never read (Not scanned)', clickable, project({ row: { fileFetchStatus: 'not-attempted' } })],
    ['rate limited (Blocked)', clickable, project({ row: { failureCategory: 'rate-limited' } })],
    ['not deferred', clickable, project({ row: { readDeferredReason: null } })],
  ];
  for (const [label, renderer, item] of unchanged) {
    const text = card(renderer, item);
    assert.equal(text.includes('Click Changed'), false, `${label}: ${text}`);
  }
  // Package Review has no Changed label: its line keeps the stored text.
  assert.equal(
    clickable.getPackageReviewFigmaWarningLine(watching),
    'Figma file updated. Use Scan Now in Settings to read it. Use Scan Now in Settings to read the latest version now.'
  );
});

test('#384 r2 copy A and F2: Figma badge tooltips on a watching and a paused project', () => {
  const renderer = loadRendererHelpers();
  const badge = (file, status) => {
    const result = renderer.getFigmaSourceStatusBadge(file, status === undefined ? null : r2Project(status));
    return { label: result.label, title: result.title };
  };
  for (const status of [undefined, 'watching']) {
    assert.deepEqual(badge({ figmaScanStatus: 'pending' }, status),
      { label: 'Not scanned', title: 'Crate has no verified scan of this Figma file. Use Scan Now in Settings to read it.' });
    assert.deepEqual(badge({ figmaScanStatus: 'waiting' }, status),
      { label: 'Changed', title: 'This Figma file changed. Use Scan Now in Settings to read it.' }, 'C2 is kept');
    assert.deepEqual(badge({ figmaScanStatus: 'waiting', figmaScanNote: 'version-not-checked' }, status),
      { label: 'Version not checked', title: "Crate couldn't check this file's version. Use Scan Now in Settings to read it." });
  }
  for (const status of ['paused', 'packaged']) {
    assert.deepEqual(badge({ figmaScanStatus: 'pending' }, status),
      { label: 'Not scanned', title: `Crate has no verified scan of this Figma file. ${R2_PAUSED_READ}` });
    assert.deepEqual(badge({ figmaScanStatus: 'waiting' }, status),
      { label: 'Changed', title: `This Figma file changed. ${R2_PAUSED_READ}` });
    assert.deepEqual(badge({ figmaScanStatus: 'waiting', figmaScanNote: 'version-not-checked' }, status),
      { label: 'Version not checked', title: `Crate couldn't check this file's version. ${R2_PAUSED_READ}` });
  }
  // The other badges do not depend on the project.
  assert.equal(badge({ figmaScanStatus: 'ready' }, 'paused').title, badge({ figmaScanStatus: 'ready' }, 'watching').title);
  assert.equal(badge({ figmaScanStatus: 'blocked' }, 'paused').label, 'Blocked');
});

test('#384 r2 copy A: pausing a project rebuilds its Figma source row, so the tooltip follows the project', () => {
  const renderer = loadRendererHelpers();
  const item = { name: 'Figma file', virtualFigmaSource: true, figmaScanStatus: 'waiting' };
  const signatureFor = (status) => {
    vm.runInContext(`state.projects = [{ id: 'figma-r2-signature', status: ${JSON.stringify(status)} }]; state.selectedProjectId = 'figma-r2-signature';`, renderer);
    return renderer.getRendererItemSignature(item);
  };
  assert.notEqual(signatureFor('watching'), signatureFor('paused'));
  const local = { name: 'Local.png', ext: '.png' };
  vm.runInContext("state.projects = [{ id: 'figma-r2-signature', status: 'watching' }];", renderer);
  const watching = renderer.getRendererItemSignature(local);
  vm.runInContext("state.projects = [{ id: 'figma-r2-signature', status: 'paused' }];", renderer);
  assert.equal(renderer.getRendererItemSignature(local), watching, 'a non-Figma row is unaffected');
});

test('#384 r2 copy B: the never-read row on a paused project says to package or Start Watching; suffixes are kept', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const rows = [
    ['', '.'],
    ['; your Figma seat allows only a few full reads', '; your Figma seat allows only a few full reads.'],
    ["; this file's Figma plan allows only a few full reads a month", "; this file's Figma plan allows only a few full reads a month."],
  ];
  for (const [suffix, ending] of rows) {
    const stored = `Use Scan Now in Settings to read this Figma file${suffix}.`;
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('watching')), stored, 'watching: unchanged');
    assert.equal(renderer.getFigmaProjectWarningText(stored, null), stored, 'no project: unchanged');
    const paused = `To read this Figma file, package the project, or click Start Watching and use Scan Now in Settings${ending}`;
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('paused')), paused);
    // C4 is kept: the paused row has the same heading and no action line.
    const card = r2CardText(renderer, document, stored, 'figma-changed', r2Project('paused'));
    assert.equal(card.includes('Figma file not scanned'), true);
    assert.equal(card.includes(paused), true, 'the paused row text is the body');
    assert.equal(card.includes(stored), false);
    assert.equal(card.includes('Use Scan Now in Settings to read the latest version now.'), false, 'no action line');
  }
});

test('#384 r2 copy C: a busy or timed-out read says to use Scan Now (watching) or to package or Start Watching (paused)', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const tail = 'No Figma assets from this file will be captured in this scan.';
  const saved = `Figma did not finish sending this file in time. Use Scan Now in Settings to try again. ${tail}`;
  const legacy = `Figma did not finish sending this file in time. Crate will try again on the next scan. ${tail}`;
  const pausedSentence = 'To try again, package the project, or click Start Watching and use Scan Now in Settings.';
  for (const stored of [saved, legacy]) {
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('watching')), saved, 'watching: the Scan Now sentence');
    assert.equal(renderer.getFigmaProjectWarningText(stored, null), saved);
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('paused')),
      `Figma did not finish sending this file in time. ${pausedSentence} ${tail}`);
  }
  // The card: the action line and the kept "If it keeps failing" line.
  const watchingCard = r2CardText(renderer, document, legacy, 'figma-busy', r2Project('watching'));
  assert.equal(watchingCard.includes('Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.'), true);
  assert.doesNotMatch(watchingCard, /next scan/);
  const pausedCard = r2CardText(renderer, document, saved, 'figma-busy', r2Project('paused'));
  assert.equal(pausedCard.includes(`${pausedSentence} If it keeps failing, check the Figma link.`), true);
  assert.equal(pausedCard.includes('Use Scan Now in Settings to try again.'), false, 'a paused project is never told to use Scan Now alone');
  // Package Review's Figma line follows the project too.
  const project = status => ({ status, figmaSession: { warnings: [legacy], trackedFiles: [{ failureCategory: 'figma-busy', warning: legacy }] } });
  assert.doesNotMatch(renderer.getPackageReviewFigmaWarningLine(project('watching')), /next scan|To try again/);
  assert.doesNotMatch(renderer.getPackageReviewFigmaWarningLine(project('paused')), /next scan|Use Scan Now in Settings to try again/);
  // The parser saves the Scan Now sentence; the old promise is gone.
  const parserSource = fs.readFileSync(path.join(__dirname, '..', 'parsers', 'figma.js'), 'utf8');
  assert.equal(parserSource.includes('Figma did not finish sending this file in time. Use Scan Now in Settings to try again.'), true);
  assert.equal(parserSource.includes('Crate will try again on the next scan.'), false);
});

test('#384 r2 copy F2: a version Crate could not check, on a watching and a paused project', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const watching = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
  const paused = `Crate couldn't check this file's version. ${R2_PAUSED_READ}`;
  for (const stored of [watching, "Crate couldn't check this file's version. Use Scan Now to read it."]) {
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('watching')), watching);
    assert.equal(renderer.getFigmaProjectWarningText(stored, r2Project('paused')), paused);
    const card = r2CardText(renderer, document, stored, 'figma-changed', r2Project('paused'));
    assert.equal(card.includes('Figma version not checked'), true, 'the heading is kept');
    assert.equal(card.includes(paused), true);
    assert.equal(card.includes('Use Scan Now in Settings to read the latest version now.'), false);
  }
  const project = { status: 'paused', figmaSession: { warnings: [watching], trackedFiles: [{ failureCategory: 'figma-changed', warning: watching }] } };
  assert.equal(renderer.getPackageReviewFigmaWarningLine(project), paused, 'the note alone');
});

test('#384 r2 copy D: Connect refused while Figma asks Crate to wait', () => {
  const renderer = loadRendererHelpers();
  const now = Date.now();
  const known = renderer.getFigmaConnectWaitMessage(now + 10 * 60_000, now);
  assert.match(known, /^Figma is temporarily limiting connection checks\. Try again after [^.]+\.$/);
  assert.equal(known.split('Try again after').length - 1, 1, 'the time appears once');
  for (const unknown of [null, undefined, 'soon', now + 40 * 24 * 60 * 60_000]) {
    assert.equal(renderer.getFigmaConnectWaitMessage(unknown, now),
      'Figma is temporarily limiting connection checks. Wait for the cooldown, then try again.');
  }
  assert.equal(renderer.getFigmaConnectWaitMessage(now - 1, now), 'Figma was limiting connection checks. Try connecting again now.');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.equal(appSource.includes('showToast(getFigmaConnectWaitMessage(result.retryAt));'), true);
  assert.equal(appSource.includes('Try again shortly'), false);
});

// #384 fix c1 (FU-1, Neon): Connect's wait wording reads one clock.  The
// caller's `now` decides both the bounds and the same-day format, so a
// message is never worded against one time and bounded by another.
test('#384 fix c1 FU-1: the Connect wait message uses the caller\'s clock throughout', () => {
  const renderer = loadRendererHelpers();
  const sameDay = retryAt => `Try again after ${new Date(retryAt).toLocaleString([], { hour: 'numeric', minute: '2-digit' })}.`;
  const otherDay = retryAt => `Try again after ${new Date(retryAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`;
  // A clock years from the real one, either way: the real Date.now() would
  // put each wait outside the 31-day bound or in the past.
  for (const now of [new Date(2031, 0, 15, 12, 0).getTime(), new Date(2021, 0, 15, 12, 0).getTime()]) {
    const soon = now + 10 * 60_000;
    assert.equal(renderer.formatFigmaRetryTime(soon, now), sameDay(soon));
    assert.equal(renderer.getFigmaConnectWaitMessage(soon, now), `Figma is temporarily limiting connection checks. ${sameDay(soon)}`);
    const later = now + 2 * 24 * 60 * 60_000;
    assert.equal(renderer.formatFigmaRetryTime(later, now), otherDay(later), 'another day of the caller\'s clock');
    assert.equal(renderer.getFigmaConnectWaitMessage(later, now), `Figma is temporarily limiting connection checks. ${otherDay(later)}`);
    assert.equal(renderer.getFigmaConnectWaitMessage(now - 1, now), 'Figma was limiting connection checks. Try connecting again now.');
  }
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const start = appSource.indexOf('function getFigmaConnectWaitMessage(');
  assert.match(appSource.slice(start, appSource.indexOf('\n}', start)), /formatFigmaRetryTime\(retryAt, now\)/);
});

// #384 fix c1 (MF-5, Bryant's shared default, as C4 on the card): a Figma
// file Crate has never read shows its note alone in Package Review, with no
// action line, on a watching and a paused project.  A refused version check
// still shows its own note alone, and a changed file keeps its action.
test('#384 fix c1 MF-5: Package Review shows a never-read file\'s note with no action line', () => {
  const document = createDocumentStub();
  const renderer = loadRendererHelpers(document);
  const project = (status, warning) => ({ status, figmaSession: { warnings: [warning], trackedFiles: [{ failureCategory: 'figma-changed', readDeferredReason: 'low-seat', warning }] } });
  const neverRead = [
    'Use Scan Now in Settings to read this Figma file.',
    'Use Scan Now in Settings to read this Figma file; your Figma seat allows only a few full reads.',
    "Use Scan Now in Settings to read this Figma file; this file's Figma plan allows only a few full reads a month.",
  ];
  for (const status of ['watching', 'paused']) {
    for (const note of neverRead) {
      const stored = project(status, note);
      const line = renderer.getPackageReviewFigmaWarningLine(stored);
      assert.equal(line, renderer.getFigmaProjectWarningText(note, stored), `${status}: the note alone: ${line}`);
      assert.doesNotMatch(line, /latest version now/, `${status}: no action line`);
    }
    // Version not checked: unchanged (the note alone).
    const versionNote = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
    const versionProject = project(status, versionNote);
    assert.equal(renderer.getPackageReviewFigmaWarningLine(versionProject), renderer.getFigmaProjectWarningText(versionNote, versionProject));
  }
  // A file read before that changed keeps its action line.
  assert.equal(
    renderer.getPackageReviewFigmaWarningLine(project('watching', 'Figma file updated. Use Scan Now in Settings to read it.')),
    'Figma file updated. Use Scan Now in Settings to read it. Use Scan Now in Settings to read the latest version now.'
  );
});

test('#384 r2 copy E: the Settings-only hint for a token without file_metadata:read', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const hint = "Crate can't check for changes in the background with this Figma token. Use Scan Now, or reconnect with a token that has the file metadata (read) scope.";
  assert.equal(html.split(hint).length - 1, 1, 'one hint, in Settings');
  assert.match(html, new RegExp(`id="figma-scope-hint"[^>]*>${hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</div>`));
  assert.equal(html.includes('less often'), false);
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.equal(appSource.includes('file metadata (read)'), false, 'no per-row hint');
});

// PR-7 fix round 6 (Neon r6 L2, N6-02): a source row built from imported
// Figma assets shows the same badge as one built from the tracked-file
// projection alone.
test('Figma source rows built from imported assets also show "Version not checked" for a refused version check', () => {
  const note = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'figma-version-not-checked-materialized',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'PRIVATE_FILE_A' }, { key: 'PRIVATE_FILE_B' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Campaign A', figmaSourceIdentity: 'opaque-source-a', figmaScanStatus: 'waiting', figmaScanNote: 'version-not-checked' },
      { displayName: 'Campaign B', figmaSourceIdentity: 'opaque-source-b', figmaScanStatus: 'waiting' },
    ],
  }, [
    {
      name: 'Campaign_A.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign A',
      figmaSourceIdentity: 'opaque-source-a', projectRole: 'asset', assetOrigin: 'added',
      visualIdentity: 'figma-asset-a', visualRevision: 'figma-a-r1',
    },
    {
      name: 'Campaign_B.png', ext: '.png', appFamily: 'figma', sourceName: 'Campaign B',
      figmaSourceIdentity: 'opaque-source-b', projectRole: 'asset', assetOrigin: 'added',
      visualIdentity: 'figma-asset-b', visualRevision: 'figma-b-r1',
    },
  ]);
  const rows = [...elements['project-file-list'].children];
  const findBadge = node => {
    if (!node) return null;
    if (String(node.className || '').includes('file-status-badge')) return node;
    for (const child of node.children || []) {
      const found = findBadge(child);
      if (found) return found;
    }
    return null;
  };
  const sourceBadgeOf = name => {
    const badges = rows
      .filter(row => getElementTreeText(row).includes(name))
      .map(findBadge)
      .filter(Boolean)
      .map(badge => ({ label: badge.textContent, title: badge.title }));
    assert.ok(badges.length > 0, `${name} has a status badge`);
    return badges;
  };
  assert.deepEqual(sourceBadgeOf('Campaign A').filter(badge => badge.label === 'Version not checked'),
    [{ label: 'Version not checked', title: note }], 'the source row built from its assets says so');
  assert.equal(sourceBadgeOf('Campaign A').some(badge => badge.label === 'Changed'), false);
  assert.equal(sourceBadgeOf('Campaign B').some(badge => badge.label === 'Changed'), true, 'an ordinary change still shows Changed');
  assert.equal(rows.every(row => !String(row.dataset.renderKey).includes('PRIVATE_')), true);
});

test('Package Review recovery uses the persisted Figma failure category without changing the package gate', () => {
  const renderer = loadRendererHelpers();
  const error = 'Crate could not securely retrieve all Figma assets. No package was written. Try again.';
  const project = category => ({
    figmaSession: { trackedFiles: [{ failureCategory: category }] },
  });

  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('connection')),
    'Reconnect Figma in Settings, then try packaging again.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('rate-limited')),
    'Wait for the Figma cooldown, then try packaging again.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('file-access')),
    'Check access or replace the Figma link, then try packaging again.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('scope')),
    'Use the exact Figma page or layer link, or replace the Figma link, then try packaging again.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('unknown')),
    'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('too-large')),
    'This Figma file is too large for Crate to read yet. Remove the Figma link or use a smaller file, then try packaging again.'
  );
  assert.equal(
    renderer.getPackageReviewRecoveryMessage(error, null, project('figma-busy')),
    'Figma did not respond in time. Try packaging again in a moment.'
  );
});

test('opening Package shows a retry when a background check invalidates a pending render', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'render-change', name: 'Campaign', status: 'watching', files: [] };
  const error = 'Crate could not securely retrieve all Figma assets. No package was written. Try again.';
  let scans = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ++scans === 1
      ? { figmaImport: { outcome: 'running', phase: 'hydrating', done: 0, total: 2 } }
      : { error },
    preparePackageReview: async () => ({ error }),
    getProjects: async () => [{ ...project, figmaSession: { trackedFiles: [{ failureCategory: 'figma-changed' }] } }],
  } }, { setTimeout: (...args) => setTimeout(...args).unref() });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  assert.equal(await renderer.showPackageModal(), false);
  assert.equal(scans, 2);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package-review-message'].textContent,
    'The Figma file changed. Try packaging again to read the latest version.');
  assert.equal(elements['btn-confirm-package'].disabled, true);
});

test('first Package Now failure uses the refreshed Figma category recovery copy', async () => {
  const transferError = 'Crate could not securely retrieve all Figma assets. No package was written. Try again.';
  const cases = [
    ['file-access', 'Check access or replace the Figma link, then try packaging again.'],
    ['scope', 'Use the exact Figma page or layer link, or replace the Figma link, then try packaging again.'],
    ['rate-limited', 'Wait for the Figma cooldown, then try packaging again.'],
    ['unknown', 'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.'],
  ];

  for (const [caseIndex, [category, expectedMessage]] of cases.entries()) {
    const { document, elements } = createInteractiveRendererDom();
    const project = {
      id: `first-package-failure-${category}`,
      name: `First Package Failure ${category}`,
      type: 'branding',
      status: 'watching',
      files: [],
      pendingFiles: [],
      excludedAssetKeys: [],
      figmaScopeMode: 'current-page',
      figmaTrackedFiles: [{ key: `safe-${category}` }],
      figmaSession: { trackedFiles: [], warnings: [] },
    };
    const refreshedProject = {
      ...project,
      figmaSession: {
        trackedFiles: [{ failureCategory: category }],
        warnings: ['Figma scan needs attention.'],
      },
    };
    const review = {
      token: `00000000-0000-4000-8000-0000000004${String(caseIndex + 1).padStart(2, '0')}`,
      projectId: project.id,
      files: [],
      totalFiles: 0,
      materializable: true,
    };
    let projectSnapshot = project;
    let packageCalls = 0;
    const renderer = loadRendererHelpers(document, { crate: {
      getProjects: async () => [projectSnapshot],
      preScanSession: async () => ({ success: true }),
      preparePackageReview: async () => review,
      packageProject: async projectId => {
        packageCalls++;
        assert.equal(projectId, project.id);
        return { error: transferError };
      },
    } });
    renderer.testProject = project;
    vm.runInContext(`
      state.projects = [testProject];
      state.selectedProjectId = testProject.id;
      state.settings = { namingTemplate: '{Project}_{Date}' };
      state.packageOutputPath = '/private/tmp/crate-synthetic-output';
    `, renderer);

    assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
    projectSnapshot = refreshedProject;
    await renderer.confirmPackage();

    assert.equal(packageCalls, 1);
    assert.equal(elements['modal-package-review-message'].textContent, expectedMessage);
  }
});

test('Figma retry copy falls back safely for expired or invalid timestamps', () => {
  const renderer = loadRendererHelpers();
  const warning = 'Figma is temporarily rate limiting this scan.';

  assert.equal(renderer.getFigmaWarningDisplayText(warning, Date.now() - 1), warning);
  assert.equal(renderer.getFigmaWarningDisplayText(warning, 'Retry-After: SECRET'), warning);
  assert.equal(renderer.formatFigmaRetryTime(Number.MAX_SAFE_INTEGER), '');
});

test('Package Review shows the persisted Figma retry time', () => {
  const { document, elements } = createInteractiveRendererDom();
  const retryAt = Date.now() + 120_000;
  const warning = 'Figma is temporarily rate limiting this scan.';
  const project = {
    id: 'figma-rate-limit-review',
    name: 'Figma Rate Limit Review',
    files: [],
    figmaTrackedFiles: [{ key: 'safe-key' }],
    figmaSession: { warnings: [warning], rateLimitRetryAt: retryAt, trackedFiles: [] },
  };
  const renderer = loadRendererHelpers(document, { crate: {} });

  renderer.renderPackageReview(project, { projectId: project.id, materializable: false, files: [] });

  assert.equal(elements['modal-figma-warning'].textContent.includes('Try again after'), true);
  assert.equal(elements['btn-confirm-package'].disabled, true);
});

test('Package Review reports authoritative unavailable counts and resets blocked-review scrolling', () => {
  const { document, elements, packageReviewDialog } = createInteractiveRendererDom();
  const project = { id: 'unavailable-review-summary', name: 'Unavailable Review', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {} });

  packageReviewDialog.scrollTop = 180;
  renderer.renderPackageReview(project, {
    projectId: project.id,
    materializable: false,
    message: 'Review required before packaging.',
    files: [
      { name: 'Ready.ai', ext: '.ai', projectRole: 'source', assetOrigin: 'existing', status: 'ready' },
      { name: 'Missing.png', ext: '.png', projectRole: 'asset', assetOrigin: 'existing', status: 'missing' },
      { name: 'Unavailable.mov', ext: '.mov', projectRole: 'asset', assetOrigin: 'added', status: 'unavailable' },
    ],
  });

  const summary = getElementTreeText(elements['package-review-summary-list']);
  assert.equal(summary.includes('Working files 1'), true);
  assert.equal(summary.includes('Existing assets 1'), true);
  assert.equal(summary.includes('Added while working 1'), true);
  assert.equal(summary.includes('Needs Review 2'), true);
  assert.equal(packageReviewDialog.scrollTop, 0);
  assert.equal(elements['modal-package-review-message'].focused, true);
});

test('Package Review minimizes custom destination paths in renderer labels', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.testProject = { id: 'private-destination-review', name: 'Private Destination', files: [] };
  vm.runInContext("state.packageOutputPath = '/Users/private/Client Work/Deliverables';", renderer);

  renderer.renderPackageReview(renderer.testProject, {
    projectId: renderer.testProject.id,
    token: '00000000-0000-4000-8000-000000000113',
    materializable: true,
    files: [],
  });

  assert.equal(elements['modal-dest-path'].textContent, 'Selected output folder');
  assert.equal(elements['modal-dest-path'].textContent.includes('/Users/'), false);
  assert.equal(renderer.getPackageDestinationLabel(null), 'Choose a folder before packaging');
});

test('Package Review binds duplicate display names to distinct authoritative visual identities', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const calls = [];
  const project = { id: 'duplicate-review-visuals', name: 'Duplicate Review', files: [] };
  const renderer = loadRendererHelpers(document, { crate: {
    getFileVisual: async (projectId, identity, revision) => {
      calls.push([projectId, identity, revision]);
      return { kind: 'fallback' };
    },
  } });

  renderer.renderPackageReview(project, {
    projectId: project.id,
    token: '00000000-0000-4000-8000-000000000112',
    materializable: true,
    files: [
      { name: 'Shared.png', ext: '.png', visualIdentity: 'opaque-directory-a', visualRevision: 'revision-directory-a' },
      { name: 'Shared.png', ext: '.png', visualIdentity: 'opaque-directory-b', visualRevision: 'revision-directory-b' },
    ],
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(calls, [
    [project.id, 'opaque-directory-a', 'revision-directory-a'],
    [project.id, 'opaque-directory-b', 'revision-directory-b'],
  ]);
  assert.equal(elements['modal-file-list'].children.length, 2);
  assert.equal(getElementTreeText(elements['modal-file-list']).includes('/synthetic/'), false);
});

test('renderer project counts need authoritative membership even with an Existing Assets decision', () => {
  const renderer = loadRendererHelpers(createDocumentStub({}));
  const project = {
    status: 'paused',
    files: [
      { path: '/synthetic/Project.ai', name: 'Project.ai' },
      { path: '/synthetic/Existing.png', name: 'Existing.png' },
    ],
    excludedAssetKeys: ['/synthetic/Existing.png'],
  };

  assert.equal(renderer.getStatusLabel(project), 'Paused');
});

test('renderer does not infer membership counts from regenerated embedded PSD exclusion keys', () => {
  const renderer = loadRendererHelpers(createDocumentStub({}));
  const parentPsd = '/Synthetic/Project.psd';
  const project = {
    status: 'paused',
    files: [
      { path: parentPsd, name: 'Project.psd' },
      {
        name: 'Embedded.png', fileId: 'regenerated-id', embedded: true,
        source: 'scan-on-save-embedded', parentPsd,
        embeddedOriginalName: 'Embedded.png', embeddedIndex: 0,
      },
    ],
    excludedAssetKeys: ['embedded-psd:/synthetic/project.psd:0:Embedded.png'],
  };

  assert.equal(renderer.getStatusLabel(project), 'Paused');
});

test('Current Project raw fallback omits private source metadata when the asset workspace fails', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const privateSourcePath = '/Users/synthetic/Private Client/Working.ai';
  const parentPsd = '/Users/synthetic/Private Client/Working.psd';
  const project = {
    id: 'private-current-project-fallback',
    name: 'Private Fallback',
    type: 'branding',
    status: 'paused',
    files: [
      {
        name: 'Working.ai', path: privateSourcePath, ext: '.ai', fileId: 'working-source',
        assetOrigin: 'added', projectRole: 'source', captureEvidence: { appFamily: 'illustrator', sourceName: privateSourcePath },
      },
      {
        name: 'Embedded.png', fileId: 'regenerated-embedded-id', ext: '.png', embedded: true,
        source: 'scan-on-save-embedded', parentPsd, embeddedOriginalName: 'Embedded.png', embeddedIndex: 0,
        assetOrigin: 'added', projectRole: 'asset', captureEvidence: { appFamily: 'photoshop', sourceName: parentPsd },
      },
    ],
    pendingFiles: [{
      name: 'Needs_Save.png', ext: '.png', fileId: 'needs-save', captureState: 'needs-save',
      captureEvidence: { appFamily: 'illustrator', sourceName: privateSourcePath },
    }],
    excludedAssetKeys: [`embedded-psd:${parentPsd.toLowerCase()}:0:Embedded.png`],
    assetBaseline: { status: 'included', decision: 'include' },
  };
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async () => {
      throw new Error('synthetic workspace failure');
    },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.assetWorkspace = null;
  `, renderer);

  await renderer.renderFiles();

  assert.equal(elements['files-status-text'].textContent, 'Paused');
  assert.equal(renderer.getStatusLabel(project), 'Paused');
  assert.equal(elements['added-assets-list'].children.length, 1);
  assert.equal(elements['pending-file-list'].children.length, 1);
  const renderedText = [
    getElementTreeText(elements['project-file-list']),
    getElementTreeText(elements['added-assets-list']),
    getElementTreeText(elements['pending-file-list']),
  ].join(' ');
  const searchableMetadata = [
    ...elements['project-file-list'].children,
    ...elements['added-assets-list'].children,
    ...elements['pending-file-list'].children,
  ].map(row => JSON.stringify(row.dataset)).join(' ');
  assert.equal(renderedText.includes(privateSourcePath), false);
  assert.equal(renderedText.includes(parentPsd), false);
  assert.equal(searchableMetadata.includes(privateSourcePath), false);
  assert.equal(searchableMetadata.includes(parentPsd), false);
  assert.equal(renderedText.includes('Observed in Illustrator'), true);
});

test('renderer blocks Package Review until the Existing Assets decision is recorded', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'blocked-existing-assets-project',
    name: 'Blocked Existing Assets',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Blocked.ai', path: '/synthetic/Blocked.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Blocked.png', path: '/synthetic/Blocked.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  let prepareCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    preparePackageReview: async () => { prepareCalls++; return null; },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-package'].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(prepareCalls, 0);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
});

test('notification-triggered packaging opens the Existing Assets decision instead of a generic review error', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'notification-existing-assets-project',
    name: 'Notification Existing Assets',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Notification.ai', path: '/synthetic/Notification.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Notification.png', path: '/synthetic/Notification.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  let packageTrigger;
  let prepareCalls = 0;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [project],
    preparePackageReview: async () => { prepareCalls++; return null; },
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.setupMainProcessListeners();

  await packageTrigger({ projectId: project.id });

  assert.equal(prepareCalls, 0);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
});

test('notification-triggered packaging does not replace another project existing-assets decision', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const decisionProject = {
    id: 'notification-decision-project',
    name: 'Pending Existing Assets',
    type: 'branding',
    status: 'paused',
    files: [
      { name: 'Pending.ai', path: '/synthetic/Pending.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Pending.png', path: '/synthetic/Pending.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const readyProject = {
    id: 'notification-ready-project',
    name: 'Ready Project',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Ready.ai', path: '/synthetic/Ready.ai', assetOrigin: 'added', projectRole: 'source' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'empty', decision: null, establishedAt: 2 },
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000222',
    projectId: readyProject.id,
    files: readyProject.files,
    totalFiles: 1,
    folderName: 'Ready Project_2026-08-08',
    materializable: true,
  };
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [decisionProject, readyProject],
    preScanSession: async () => null,
    preparePackageReview: async () => review,
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testDecisionProject = decisionProject;
  vm.runInContext(`
    state.projects = [testDecisionProject];
    state.selectedProjectId = testDecisionProject.id;
  `, renderer);
  renderer.testProject = decisionProject;
  await renderer.syncExistingAssetsDecisionModal(decisionProject);
  renderer.setupMainProcessListeners();

  await packageTrigger({ projectId: readyProject.id });

  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), decisionProject.id);
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), decisionProject.id);
});

test('an in-flight Existing Assets decision blocks a competing notification transition', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projectA = {
    id: 'decision-race-a',
    name: 'Decision A',
    status: 'paused',
    files: [{ name: 'A.png', path: '/synthetic/A.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const projectB = {
    id: 'decision-race-b',
    name: 'Decision B',
    status: 'watching',
    files: [{ name: 'B.png', path: '/synthetic/B.png', assetOrigin: 'existing', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 2 },
  };
  let resolveDecisionA;
  const decisionCalls = [];
  let packageTrigger;
  const decisionA = new Promise(resolve => { resolveDecisionA = resolve; });
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    setExistingAssetsDecision: async projectId => {
      decisionCalls.push(projectId);
      return projectId === projectA.id ? decisionA : { success: true, project: projectB };
    },
    getProjects: async () => [projectA, projectB],
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProjectA = projectA;
  renderer.testProjectB = projectB;
  vm.runInContext(`
    state.projects = [testProjectA, testProjectB];
    state.selectedProjectId = testProjectA.id;
  `, renderer);
  assert.equal(vm.runInContext('state.projects[0]', renderer), projectA);
  assert.equal(await renderer.showExistingAssetsDecisionModal(projectA), true);
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), projectA.id);
  assert.equal(vm.runInContext('existingAssetsModalSessionId !== null && isCurrentModalLease("modal-existing-assets", existingAssetsModalSessionId)', renderer), true);
  renderer.setupMainProcessListeners();
  const pendingDecision = renderer.submitExistingAssetsDecision('include');
  assert.deepEqual(decisionCalls, [projectA.id]);
  assert.equal(vm.runInContext('existingAssetsDecisionRequest.projectId', renderer), projectA.id);
  assert.equal(elements['btn-include-existing-assets'].disabled, true);
  assert.equal(elements['btn-skip-existing-assets'].disabled, true);

  await packageTrigger({ projectId: projectB.id });
  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), projectA.id);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(elements['existing-assets-modal-list'].children[0].children[1].textContent, 'A.png');
  assert.equal(elements['btn-include-existing-assets'].disabled, true);

  resolveDecisionA({ success: true, project: projectA });
  await pendingDecision;

  assert.equal(vm.runInContext('existingAssetsModalProjectId', renderer), null);
  assert.equal(vm.runInContext('existingAssetsDecisionRequest', renderer), null);
  assert.equal(vm.runInContext('activeModalLease', renderer), null);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), true);
});

test('Package Review routes a newly settled baseline to the sole Existing Assets decision dialog', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const awaitingProject = {
    id: 'settling-existing-assets-project',
    name: 'Settling Existing Assets',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Settling.ai', path: '/synthetic/Settling.ai', assetOrigin: null, projectRole: 'source' }],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'awaiting-first-scan', decision: null, establishedAt: null },
  };
  const settledProject = {
    ...awaitingProject,
    files: [
      { name: 'Settling.ai', path: '/synthetic/Settling.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Settling.png', path: '/synthetic/Settling.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => null,
    preparePackageReview: async () => ({ error: 'asset_baseline_decision_required' }),
    getProjects: async () => [settledProject],
  } });
  renderer.testProject = awaitingProject;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
  `, renderer);
  document.querySelector('#tab-current-project').classList.add('active');
  elements['btn-package'].focus();

  assert.equal(await renderer.showPackageModal(), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);
  assert.equal(document.activeElement, elements['btn-include-existing-assets']);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
});

test('renderer binds the selected destination after generic output drift and packages on the second click', async () => {
  const { document, elements, tabs } = createInteractiveRendererDom();
  const outputPath = '/private/tmp/crate-synthetic-output';
  const project = {
    id: 'destination-bound-review-project',
    name: 'Destination Bound Review',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Bound.ai', ext: '.ai' }],
  };
  const initialReview = {
    token: '00000000-0000-4000-8000-000000000111',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    folderName: 'Destination Bound Review_2026-08-02',
    materializable: true,
  };
  const boundReview = {
    ...initialReview,
    token: '00000000-0000-4000-8000-000000000112',
    folderName: 'Destination Bound Review_2026-08-02_1',
  };
  const prepareCalls = [];
  const packageCalls = [];
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async (...args) => {
      prepareCalls.push(args);
      return prepareCalls.length === 1 ? initialReview : boundReview;
    },
    getProjects: async () => {
      if (packageCalls.length >= 2) throw new Error('synthetic post-package refresh failure');
      return [project];
    },
    getUsage: async () => ({ packagesThisMonth: 1, packageLimit: 25 }),
    packageProject: async (...args) => {
      packageCalls.push(args);
      if (packageCalls.length === 1) return { error: 'package_output_changed' };
      return {
        success: true,
        copiedCount: 1,
        embeddedCount: 0,
        totalFiles: 1,
        folderPath: `${outputPath}/${boundReview.folderName}`,
        errors: [],
      };
    },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}', showPackageDetails: false };
    state.packageOutputPath = '${outputPath}';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  await renderer.confirmPackage();

  assert.deepEqual(prepareCalls, [[project.id], [project.id, outputPath]]);
  assert.equal(packageCalls.length, 1);
  assert.equal(packageCalls[0][2], initialReview.token);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-folder-name'].textContent, boundReview.folderName);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), boundReview.token);

  await renderer.confirmPackage();

  assert.equal(packageCalls.length, 2);
  assert.equal(packageCalls[1][2], boundReview.token);
  assert.equal(prepareCalls.length, 2);
  assert.equal(elements['modal-success'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(elements['success-path'].textContent, `${outputPath}/${boundReview.folderName}`);
  assert.equal(document.activeElement, elements['btn-success-done']);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
  vm.runInContext('state.projects = []', renderer);

  elements['btn-open-folder'].focus();
  const tabEvent = {
    type: 'keydown',
    key: 'Tab',
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-success'].dispatchEvent(tabEvent);
  assert.equal(tabEvent.defaultPrevented, true);
  assert.equal(document.activeElement, elements['btn-success-done']);

  const escapeEvent = {
    type: 'keydown',
    key: 'Escape',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-success'].dispatchEvent(escapeEvent);
  assert.equal(escapeEvent.defaultPrevented, true);
  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(document.activeElement, tabs[0]);
});

test('Done closes package success and restores every populated Projects row', () => {
  const { document, elements, tabs } = createInteractiveRendererDom();
  const projects = [
    {
      id: 'packaged-one',
      name: 'Packaged One',
      status: 'packaged',
      files: [{ name: 'Packaged-One.ai', path: '/synthetic/Packaged-One.ai' }],
      pendingFiles: [],
      excludedAssetKeys: [],
      packagedAt: Date.UTC(2026, 7, 18),
    },
    {
      id: 'paused-two',
      name: 'Paused Two',
      status: 'paused',
      files: [{ name: 'Paused-Two.psd', path: '/synthetic/Paused-Two.psd' }],
      pendingFiles: [],
      excludedAssetKeys: [],
    },
    {
      id: 'packaged-three',
      name: 'Packaged Three',
      status: 'packaged',
      files: [{ name: 'Packaged-Three.pdf', path: '/synthetic/Packaged-Three.pdf' }],
      pendingFiles: [],
      excludedAssetKeys: [],
      packagedAt: Date.UTC(2026, 7, 18),
    },
  ];
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.testProjects = projects;
  vm.runInContext('state.projects = testProjects', renderer);
  renderer.setupEventListeners();
  renderer.showPackageSuccessModal();

  assert.equal(elements['modal-success'].classList.contains('hidden'), false);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
  assert.equal(document.activeElement, elements['btn-success-done']);
  assert.doesNotThrow(() => elements['btn-success-done'].click());

  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(elements['app-sidebar'].getAttribute('aria-hidden'), undefined);
  assert.equal(elements['app-main'].getAttribute('aria-hidden'), undefined);
  assert.equal(tabs[0].classList.contains('active'), true);
  assert.equal(elements['tab-projects'].classList.contains('active'), true);
  assert.equal(elements['projects-empty'].classList.contains('hidden'), true);
  assert.equal(elements['projects-list'].classList.contains('hidden'), false);
  assert.equal(elements['project-rows'].children.length, 3);
  assert.deepEqual(
    elements['project-rows'].children.map(row => row.dataset.id),
    projects.map(project => project.id),
  );
  assert.equal(document.activeElement, tabs[0]);
});

test('renderer surfaces typed Package Review scan diagnostics without private values', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const privatePath = '/Users/synthetic/Private Client/Private_Project.ai';
  const privatePsdPath = '/Users/synthetic/Private Client/Private_Project.psd';
  const privateVolumePath = '/Volumes/Private Client/Private_Project.ai';
  const privateUrl = 'https://figma.com/design/private-file';
  const privateToken = 'private-review-token-should-not-appear';
  const project = {
    id: 'diagnostic-review-project',
    name: 'Diagnostic Review',
    type: 'branding',
    status: 'watching',
    files: [
      {
        name: 'Private_Project.ai', ext: '.ai', fileId: 'source-key', assetOrigin: 'existing', projectRole: 'source',
        sourceName: '/Users/synthetic/Private Client/Private_Project.ai',
        captureEvidence: { appFamily: 'illustrator', sourceName: 'file:///Users/synthetic/Private Client/Private_Project.ai' },
      },
      {
        name: 'Included.png', ext: '.png', fileId: 'included-key', assetOrigin: 'existing', projectRole: 'asset',
        sourceName: 'https://figma.com/design/private-file',
        captureEvidence: {
          appFamily: 'illustrator',
          sourceName: '/Volumes/Private Client/Private_Project.ai',
          relationshipSourcePath: '/Users/synthetic/Private Client/Private_Project.ai',
        },
      },
      {
        name: 'Excluded.png', ext: '.png', fileId: 'excluded-key', assetOrigin: 'added', projectRole: 'asset',
        sourceName: 'Excluded Source.ai',
        captureEvidence: { appFamily: 'illustrator' },
      },
      {
        name: 'Embedded.png', ext: '.png', fileId: 'regenerated-embedded-id', assetOrigin: 'added', projectRole: 'asset',
        embedded: true, source: 'scan-on-save-embedded', parentPsd: privatePsdPath,
        embeddedOriginalName: 'Embedded.png', embeddedIndex: 0,
        captureEvidence: { appFamily: 'photoshop', sourceName: 'Private_Project.psd' },
      },
    ],
    excludedAssetKeys: ['excluded-key', `embedded-psd:${privatePsdPath.toLowerCase()}:0:Embedded.png`],
  };
  let assetWorkspaceCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async projectId => {
      assetWorkspaceCalls += 1;
      assert.equal(projectId, project.id);
      return {
        projectId,
        files: project.files.map(file => ({
          ...file,
          excluded: file.fileId === 'excluded-key' || file.fileId === 'regenerated-embedded-id',
        })),
        pendingFiles: [],
      };
    },
    preparePackageReview: async () => ({
      error: 'package_scan_incomplete',
      diagnostics: {
        failurePhase: 'pre-package-discovery',
        phaseElapsedMs: 8000,
        candidateCount: 129,
        xattrResolvedCount: 128,
        metadataFallbackCount: 1,
        sourcePath: privatePath,
        fileName: 'Private_Project.ai',
        token: privateToken,
      },
    }),
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
  const message = elements['modal-package-review-message'].textContent;
  assert.equal(
    message,
    'File checks failed. Save the diagnostic, then retry. ' +
      'Diagnostic: code package_scan_incomplete · phase pre-package-discovery · elapsed 8000 ms · ' +
      'candidates 129 · xattr resolved 128 · metadata fallback 1.'
  );
  assert.equal(message.includes(privatePath), false);
  assert.equal(message.includes('Private_Project.ai'), false);
  assert.equal(message.includes(privateToken), false);
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  const reviewFilesText = getElementTreeText(elements['modal-file-list']);
  assert.equal(elements['modal-file-list'].children.length, 2);
  assert.equal(assetWorkspaceCalls, 1);
  assert.equal(reviewFilesText.includes('Illustrator · Private_Project.ai'), true);
  assert.equal(reviewFilesText.includes('Included.png'), true);
  assert.equal(reviewFilesText.includes('Excluded.png'), false);
  assert.equal(reviewFilesText.includes('Embedded.png'), false);
  assert.equal(reviewFilesText.includes(privatePath), false);
  assert.equal(reviewFilesText.includes(privateVolumePath), false);
  assert.equal(reviewFilesText.includes(privateUrl), false);
  assert.equal(elements['package-review-total'].textContent, '2 visual assets');
  assert.equal(getElementTreeText(elements['package-review-summary-list']).includes('Working files 1'), true);
  assert.equal(getElementTreeText(elements['package-review-summary-list']).includes('Existing assets 1'), true);
  assert.equal(getElementTreeText(elements['package-review-summary-list']).includes('Added while working 0'), true);
});

test('renderer shows no guessed Package Review inventory when the asset workspace is unavailable', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const privatePath = '/Users/synthetic/Private Client/Excluded.png';
  const project = {
    id: 'unavailable-asset-workspace-project',
    name: 'Unavailable Asset Workspace',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Working.ai', ext: '.ai', fileId: 'source-key', projectRole: 'source' },
      {
        name: 'Excluded.png', ext: '.png', fileId: 'regenerated-id', embedded: true,
        source: 'scan-on-save-embedded', parentPsd: privatePath, embeddedOriginalName: 'Excluded.png', embeddedIndex: 0,
      },
    ],
    excludedAssetKeys: [`embedded-psd:${privatePath.toLowerCase()}:0:Excluded.png`],
  };
  const renderer = loadRendererHelpers(document, { crate: {
    getAssetWorkspace: async () => {
      throw new Error('synthetic authoritative workspace failure');
    },
    preparePackageReview: async () => ({
      error: 'package_scan_incomplete',
      diagnostics: { failurePhase: 'pre-package-discovery' },
    }),
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.assetWorkspace = null;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
  assert.equal(elements['modal-file-list'].children.length, 0);
  assert.equal(elements['package-review-total'].textContent, 'Visual assets unavailable');
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  const reviewText = getElementTreeText(elements['modal-package']);
  assert.equal(reviewText.includes('Working.ai'), false);
  assert.equal(reviewText.includes('Excluded.png'), false);
  assert.equal(reviewText.includes(privatePath), false);
});

test('renderer surfaces final package-confirmation diagnostics after Package Now', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'confirmation-diagnostic-project',
    name: 'Confirmation Diagnostic',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Confirmation.ai', ext: '.ai' }],
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000191',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  };
  const privatePath = '/Users/synthetic/Private Client/Confirmation.ai';
  const packageCalls = [];
  let prepareCalls = 0;
  const diagnosticFailure = {
    error: 'package_scan_incomplete',
    diagnostics: {
      failurePhase: 'pre-package-discovery',
      phaseElapsedMs: 8000,
      candidateCount: 129,
      xattrResolvedCount: 128,
      metadataFallbackCount: 1,
      sourcePath: privatePath,
      fileName: 'Confirmation.ai',
    },
  };
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => (++prepareCalls === 1 ? review : diagnosticFailure),
    getProjects: async () => [project],
    packageProject: async (...args) => {
      packageCalls.push(args);
      return diagnosticFailure;
    },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  await renderer.confirmPackage();

  assert.equal(packageCalls.length, 1);
  assert.equal(prepareCalls, 2);
  assert.equal(packageCalls[0][2], review.token);
  assert.equal(
    elements['modal-package-review-message'].textContent,
    'File checks failed. Save the diagnostic, then retry. ' +
      'Diagnostic: code package_scan_incomplete · phase pre-package-discovery · elapsed 8000 ms · ' +
      'candidates 129 · xattr resolved 128 · metadata fallback 1.'
  );
  assert.equal(elements['modal-package-review-message'].textContent.includes(privatePath), false);
  assert.equal(elements['modal-package-review-message'].textContent.includes('Confirmation.ai'), false);
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-success'].classList.contains('hidden'), true);
});

test('renderer disables unavailable Package Review and re-enables only after a fresh materializable review', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'unavailable-review-project',
    name: 'Unavailable Review Project',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Missing.ai', ext: '.ai' }],
  };
  const readyReview = {
    token: '00000000-0000-4000-8000-000000000201',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  };
  const unavailableReview = {
    projectId: project.id,
    files: [{ name: 'Missing.ai', status: 'missing' }],
    totalFiles: 1,
    materializable: false,
    message: 'Some files are unavailable. Resolve them before packaging.',
  };
  const recoveredReview = { ...readyReview, token: '00000000-0000-4000-8000-000000000202' };
  let preparedReview = readyReview;
  const packageCalls = [];
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => preparedReview,
    getProjects: async () => [project],
    packageProject: async (...args) => {
      packageCalls.push(args);
      return { error: 'package_review_changed', review: unavailableReview };
    },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(elements['btn-confirm-package'].disabled, false);
  await renderer.confirmPackage();
  assert.equal(packageCalls.length, 1);
  assert.equal(elements['btn-confirm-package'].disabled, true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(elements['modal-package-review-message'].textContent, unavailableReview.message);
  assert.equal(elements['modal-package-review-message'].focused, true);

  await renderer.confirmPackage();
  assert.equal(packageCalls.length, 1);
  preparedReview = recoveredReview;
  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(elements['btn-confirm-package'].disabled, false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), recoveredReview.token);
});

test('Package Review dialog exposes live status semantics and visible disabled styling', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

  assert.match(html, /id="modal-existing-assets"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /All existing assets · Working files unchanged/);
  assert.match(html, /<button[^>]*id="btn-skip-existing-assets"[^>]*>Exclude existing assets<\/button>/);
  assert.match(html, /<button[^>]*id="btn-include-existing-assets"[^>]*>Include existing assets<\/button>/);
  assert.match(html, /id="modal-package"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /<button[^>]*id="btn-change-dest"[^>]*>Choose Folder<\/button>/);
  assert.match(html, /<div(?=[^>]*id="modal-package-review-message")(?=[^>]*role="status")(?=[^>]*aria-live="polite")(?=[^>]*tabindex="-1")[^>]*>/);
  assert.match(html, /id="package-review-contents"[^>]*role="region"[^>]*tabindex="0"/);
  assert.match(html, /id="modal-file-list"[^>]*role="list"/);
  assert.match(html, /id="asset-review-heading"[^>]*tabindex="-1"/);
  assert.match(html, /data-asset-filter="all"[^>]*aria-pressed="true"/);
  assert.match(html, /data-asset-filter="existing"[^>]*aria-pressed="false"/);
  assert.match(html, /<input(?=[^>]*id="toggle-package-folders")(?=[^>]*aria-labelledby="setting-package-folders-label")[^>]*>/);
  assert.match(html, /id="toggle-package-review-folders"[^>]*aria-labelledby="package-review-organization-label"[^>]*aria-describedby="package-review-organization-status"/);
  assert.match(css, /\.modal-btn-primary:disabled[\s\S]*cursor:\s*not-allowed/);
  assert.match(css, /\.modal-review-message\.is-empty\s*\{[\s\S]*visibility:\s*hidden;/);
  assert.match(css, /#btn-package,[\s\S]*#btn-cancel-package\s*\{[\s\S]*min-height:\s*40px;[\s\S]*white-space:\s*nowrap;/);
  assert.match(css, /#btn-package\s*\{\s*min-width:\s*144px;\s*\}/);
  assert.match(css, /\.package-review-modal\s*\{(?=[^}]*position:\s*relative;)(?=[^}]*overflow-x:\s*hidden;)(?=[^}]*overflow-y:\s*auto;)[^}]*\}/);
  assert.match(css, /\.toggle input:focus-visible \+ \.toggle-slider\s*\{(?=[^}]*outline:\s*2px solid var\(--black\);)(?=[^}]*outline-offset:\s*3px;)[^}]*\}/);
  assert.match(html, /id="modal-upgrade"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-describedby="upgrade-subtitle"/);
  assert.match(html, /<button[^>]*id="btn-dismiss-upgrade"[^>]*>Close[\s\S]*<\/button>/);
  assert.match(css, /\.dismiss-link:focus-visible[\s\S]*outline:/);
});

test('navigation uses Projects, Quick Package, and Project Workspace consistently', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const visibleHtml = html.replace(/<!--[\s\S]*?-->/g, '');

  assert.match(
    visibleHtml,
    /<button(?=[^>]*data-tab="projects")[^>]*>\s*Projects\s*<\/button>[\s\S]*<button(?=[^>]*data-tab="current-project")[^>]*>\s*Project Workspace\s*<\/button>[\s\S]*<button(?=[^>]*data-tab="quick-package")[^>]*>\s*Quick Package\s*<\/button>/
  );
  assert.doesNotMatch(visibleHtml, /id="btn-review-assets-back"/);
  assert.match(visibleHtml, /id="btn-review-assets-continue"/);
  assert.equal(visibleHtml.includes('Current Project'), false);
});

test('new project creation removes category pills and requests automatic app detection', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const visibleHtml = html.replace(/<!--[\s\S]*?-->/g, '');
  const { document, elements } = createInteractiveRendererDom();
  const createCalls = [];
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async (...args) => {
        createCalls.push(args);
        return { error: 'test_stop_after_request' };
      },
      getProjects: async () => [],
    },
  });

  document.querySelector('#input-project-name').value = 'Mixed App Campaign';
  document.querySelector('#input-figma-scope').value = 'current-page';
  await renderer.createProject();

  assert.equal(visibleHtml.includes('Project Type'), false);
  assert.equal(visibleHtml.includes('type-pill'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(createCalls)), [[
    'Mixed App Campaign',
    'automatic',
    'current-page',
    null,
  ]]);
});

test('project creation state starts idle and leaves the Projects surface renderable', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document);
  const projects = [
    { id: 'one', name: 'One', status: 'packaged', files: [] },
    { id: 'two', name: 'Two', status: 'paused', files: [] },
    { id: 'three', name: 'Three', status: 'watching', files: [] },
  ];
  renderer.testProjects = projects;
  vm.runInContext(`
    state.projects = testProjects;
    renderProjects();
  `, renderer);

  assert.equal(vm.runInContext('projectCreationPhase', renderer), 'idle');
  assert.equal(elements['projects-empty'].classList.contains('hidden'), true);
  assert.equal(elements['projects-list'].classList.contains('hidden'), false);
  assert.equal(elements['new-project-form'].classList.contains('hidden'), true);
  assert.equal(elements['project-rows'].children.length, 3);
});

test('DOMContentLoaded clean startup renders the complete Projects surface', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const projects = [
    { id: 'startup-one', name: 'Startup One', status: 'packaged', files: [] },
    { id: 'startup-two', name: 'Startup Two', status: 'paused', files: [] },
    { id: 'startup-three', name: 'Startup Three', status: 'watching', files: [] },
  ];
  const noOp = () => {};
  loadRendererHelpers(document, { crate: {
    getProjects: async () => projects,
    getSettings: async () => ({ namingTemplate: '{Project}_{Date}' }),
    getUsage: async () => ({ packagesThisMonth: 9, packageLimit: 25 }),
    getFigmaStatus: async () => ({ connected: false }),
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: noOp,
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });

  await document.listeners.DOMContentLoaded();

  assert.equal(elements['tab-projects'].classList.contains('active'), true);
  assert.equal(elements['projects-empty'].classList.contains('hidden'), true);
  assert.equal(elements['projects-list'].classList.contains('hidden'), false);
  assert.equal(elements['new-project-form'].classList.contains('hidden'), true);
  assert.equal(elements['project-rows'].children.length, 3);
});

test('renderer startup diagnostics record success through the first frame', async () => {
  const { document } = createInteractiveRendererDom();
  const signals = [];
  let frameCallback = null;
  const noOp = () => {};
  const bridge = {
    getProjects: async () => [],
    getSettings: async () => ({}),
    getUsage: async () => ({}),
    getFigmaStatus: async () => ({ connected: false }),
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: noOp,
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
    reportRendererScriptEntered: () => signals.push('renderer-script-entered'),
    reportRendererInitEntered: () => signals.push('renderer-init-entered'),
    reportRendererStartupDataComplete: () => signals.push('renderer-startup-data-complete'),
    reportRendererStartupDataFailed: () => signals.push('renderer-startup-data-failed'),
    reportRendererFirstRenderComplete: () => signals.push('renderer-first-render-complete'),
    reportRendererFirstFrame: () => signals.push('renderer-first-frame'),
  };

  loadRendererHelpers(document, { crate: bridge }, {
    requestAnimationFrame(callback) {
      frameCallback = callback;
      return 1;
    },
  });
  await document.listeners.DOMContentLoaded();
  assert.deepEqual(signals, [
    'renderer-script-entered',
    'renderer-init-entered',
    'renderer-startup-data-complete',
    'renderer-first-render-complete',
  ]);
  assert.equal(typeof frameCallback, 'function');
  frameCallback();
  assert.equal(signals.at(-1), 'renderer-first-frame');
});

test('renderer startup diagnostics record data failure and fail open when signals throw', async () => {
  const { document } = createInteractiveRendererDom();
  const signals = [];
  let frameCallback = null;
  const noOp = () => {};
  const bridge = {
    getProjects: async () => { throw new Error('synthetic startup failure'); },
    getSettings: async () => ({}),
    getUsage: async () => ({}),
    getFigmaStatus: async () => ({ connected: false }),
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: noOp,
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
    reportRendererScriptEntered: () => { throw new Error('diagnostic bridge failed'); },
    reportRendererInitEntered: () => { throw new Error('diagnostic bridge failed'); },
    reportRendererStartupDataFailed: () => { throw new Error('diagnostic bridge failed'); },
    reportRendererFirstRenderComplete: () => { throw new Error('diagnostic bridge failed'); },
    reportRendererFirstFrame: () => { throw new Error('diagnostic bridge failed'); },
  };

  loadRendererHelpers(document, { crate: bridge }, {
    requestAnimationFrame(callback) {
      frameCallback = callback;
      return 1;
    },
  });
  await assert.doesNotReject(document.listeners.DOMContentLoaded());
  assert.equal(typeof frameCallback, 'function');
  assert.doesNotThrow(() => frameCallback());
});

test('renderer startup remains available when the diagnostic bridge is absent', async () => {
  const { document } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {});
  await assert.doesNotReject(document.listeners.DOMContentLoaded());
  assert.equal(typeof renderer.init, 'function');
});

test('project creation locks click and Enter submissions until delayed startup refreshes successfully', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedCreate = createDeferred();
  const createCalls = [];
  const projects = [{ id: 'created-project', name: 'QA project', status: 'watching', files: [] }];
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async (...args) => {
        createCalls.push(args);
        return delayedCreate.promise;
      },
      getProjects: async () => projects,
    },
  });
  renderer.setupEventListeners();
  elements['input-project-name'].value = 'QA project';

  elements['btn-create-project'].click();
  elements['input-project-name'].dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    preventDefault: () => {},
  });
  elements['btn-create-project'].click();

  assert.equal(createCalls.length, 1);
  assert.equal(elements['btn-create-project'].disabled, true);
  assert.equal(elements['btn-create-project'].textContent, 'Starting\u2026');
  assert.equal(elements['btn-create-project'].getAttribute('aria-busy'), 'true');
  assert.equal(elements['btn-cancel-project'].disabled, true);
  assert.equal(elements['new-project-form'].getAttribute('aria-busy'), 'true');
  assert.equal(elements['project-creation-status'].getAttribute('role'), 'status');
  assert.equal(elements['project-creation-status'].getAttribute('aria-live'), 'polite');
  assert.equal(elements['project-creation-status'].textContent, 'Starting project. Please wait.');

  delayedCreate.resolve(projects[0]);
  await delayedCreate.promise;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(createCalls.length, 1);
  assert.equal(elements['btn-create-project'].disabled, false);
  assert.equal(elements['btn-create-project'].textContent, '\u25B6 Start Watching');
  assert.equal(elements['btn-create-project'].getAttribute('aria-busy'), 'false');
  assert.equal(elements['btn-cancel-project'].disabled, false);
  assert.equal(elements['new-project-form'].getAttribute('aria-busy'), 'false');
  assert.equal(elements['tab-current-project'].classList.contains('active'), true);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), 'created-project');
});

test('project creation accepts double Enter as exactly one delayed startup request', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedCreate = createDeferred();
  let createCalls = 0;
  const projects = [{ id: 'enter-project', name: 'Enter project', status: 'watching', files: [] }];
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async () => {
        createCalls += 1;
        return delayedCreate.promise;
      },
      getProjects: async () => projects,
    },
  });
  renderer.setupEventListeners();
  elements['input-project-name'].value = 'Enter project';
  const enterEvent = () => ({
    type: 'keydown',
    key: 'Enter',
    preventDefault: () => {},
  });

  elements['input-project-name'].dispatchEvent(enterEvent());
  elements['input-project-name'].dispatchEvent(enterEvent());

  assert.equal(createCalls, 1);
  assert.equal(elements['btn-create-project'].disabled, true);
  assert.equal(elements['btn-create-project'].textContent, 'Starting\u2026');

  delayedCreate.resolve(projects[0]);
  await delayedCreate.promise;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(createCalls, 1);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), 'enter-project');
  assert.equal(elements['btn-create-project'].disabled, false);
});

test('never-settling project creation fails closed with restart guidance and ignores a late response', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedCreate = createDeferred();
  const timers = [];
  let nextTimerId = 1;
  let createCalls = 0;
  const fakeSetTimeout = (callback, delay) => {
    const timer = { id: nextTimerId, callback, delay, cleared: false };
    nextTimerId += 1;
    timers.push(timer);
    return timer.id;
  };
  const fakeClearTimeout = timerId => {
    const timer = timers.find(item => item.id === timerId);
    if (timer) timer.cleared = true;
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async () => {
        createCalls += 1;
        return delayedCreate.promise;
      },
      getProjects: async () => [],
    },
  }, {
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  renderer.setupEventListeners();
  elements['input-project-name'].value = 'Never settles';

  const createPromise = renderer.createProject();
  await Promise.resolve();
  const watchdog = timers.find(timer => timer.delay === 30000);
  assert.ok(watchdog);
  assert.equal(createCalls, 1);
  watchdog.callback();
  await createPromise;

  assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');
  assert.equal(elements['btn-create-project'].disabled, true);
  assert.equal(elements['btn-create-project'].textContent, 'Restart Crate to continue');
  assert.equal(elements['btn-create-project'].getAttribute('aria-busy'), 'false');
  assert.equal(elements['new-project-form'].getAttribute('aria-busy'), 'false');
  assert.equal(elements['btn-cancel-project'].disabled, true);
  assert.match(elements['project-creation-status'].textContent, /Restart Crate before trying again/);

  elements['input-project-name'].dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    preventDefault: () => {},
  });
  elements['btn-create-project'].click();
  await renderer.createProject();
  assert.equal(createCalls, 1);

  delayedCreate.resolve({ id: 'late-project', name: 'Late', status: 'watching', files: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), null);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state.projects)', renderer)), []);
});

for (const ambiguousOutcome of ['null-response', 'synchronous-rejection', 'asynchronous-rejection']) {
  test(`${ambiguousOutcome} project creation fails closed without permitting a duplicate retry`, async () => {
    const { document, elements } = createInteractiveRendererDom();
    let createCalls = 0;
    const createProject = ambiguousOutcome === 'null-response'
      ? () => {
        createCalls += 1;
        return null;
      }
      : ambiguousOutcome === 'synchronous-rejection'
        ? () => {
          createCalls += 1;
          throw new Error('synthetic synchronous failure');
        }
        : async () => {
          createCalls += 1;
          throw new Error('synthetic asynchronous failure');
        };
    const renderer = loadRendererHelpers(document, {
      crate: {
        createProject,
        getProjects: async () => [],
      },
    });
    renderer.setupEventListeners();
    elements['input-project-name'].value = 'Ambiguous project';

    await renderer.createProject();

    assert.equal(createCalls, 1);
    assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');
    assert.equal(elements['btn-create-project'].disabled, true);
    assert.equal(elements['btn-create-project'].textContent, 'Restart Crate to continue');
    assert.match(elements['project-creation-status'].textContent, /Restart Crate before trying again/);

    elements['input-project-name'].dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      preventDefault: () => {},
    });
    elements['btn-create-project'].click();
    await renderer.createProject();
    assert.equal(createCalls, 1);
  });
}

test('successful project creation uses the authoritative result when refresh is unavailable', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const createdProject = { id: 'created-result', name: 'Created result', status: 'watching', files: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async () => createdProject,
      getProjects: async () => { throw new Error('synthetic refresh failure'); },
    },
  });
  vm.runInContext(`state.projects = [{ id: 'older-project', name: 'Older', status: 'watching', files: [] }]`, renderer);
  document.querySelector('#input-project-name').value = 'Created result';

  await renderer.createProject();

  assert.deepEqual(
    JSON.parse(vm.runInContext('JSON.stringify(state.projects.map(project => ({ id: project.id, status: project.status })))', renderer)),
    [
      { id: 'older-project', status: 'paused' },
      { id: 'created-result', status: 'watching' },
    ]
  );
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), 'created-result');
  assert.equal(vm.runInContext('projectCreationPhase', renderer), 'idle');
});

for (const [typedError, figmaMessagePattern] of [
  ['max_projects_reached', null],
  ['invalid_figma_url', /could not read that Figma URL/],
  ['figma_not_connected', /Reconnect Figma in Settings/],
  ['figma_invalid_token', /Reconnect Figma in Settings/],
  ['figma_rate_limited', /temporarily limiting requests/],
  ['figma_file_unavailable', /Check access or replace the Figma link/],
  ['figma_scope_unresolved', /exact Figma page or selected layer link/],
  ['figma_verification_failed', /could not verify that Figma link/],
]) {
  test(`known project creation error ${typedError} unlocks the form without selecting a project`, async () => {
    const { document, elements } = createInteractiveRendererDom();
    const renderer = loadRendererHelpers(document, {
      crate: {
        createProject: async () => ({ error: typedError }),
        getProjects: async () => [],
      },
    });
    document.querySelector('#input-project-name').value = 'Rejected';

    await renderer.createProject();

    assert.equal(vm.runInContext('projectCreationPhase', renderer), 'idle');
    assert.equal(vm.runInContext('state.selectedProjectId', renderer), null);
    assert.equal(elements['btn-create-project'].disabled, false);
    assert.equal(elements['btn-cancel-project'].disabled, false);
    if (typedError === 'max_projects_reached') {
      assert.equal(elements['toast-message'].textContent, 'Maximum projects reached. Package or delete a project first.');
    } else {
      assert.match(elements['figma-section-error'].textContent, figmaMessagePattern);
      assert.equal(elements['project-creation-status'].textContent, '');
    }
  });
}

for (const typedError of ['future_typed_error', '']) {
  test(`unknown project creation error ${typedError || 'empty-string'} fails closed`, async () => {
    const { document, elements } = createInteractiveRendererDom();
    let createCalls = 0;
    const renderer = loadRendererHelpers(document, {
      crate: {
        createProject: async () => {
          createCalls += 1;
          return { error: typedError };
        },
        getProjects: async () => [],
      },
    });
    renderer.setupEventListeners();
    elements['input-project-name'].value = 'Unknown result';

    await renderer.createProject();

    assert.equal(createCalls, 1);
    assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');
    assert.equal(vm.runInContext('state.selectedProjectId', renderer), null);
    assert.equal(elements['btn-create-project'].disabled, true);
    assert.equal(elements['btn-create-project'].textContent, 'Restart Crate to continue');
    assert.match(elements['project-creation-status'].textContent, /could not verify which project started/);

    elements['input-project-name'].dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      preventDefault: () => {},
    });
    elements['btn-create-project'].click();
    assert.equal(createCalls, 1);
  });
}

for (const eventRoute of ['files', 'project', 'pending', 'package']) {
  test(`${eventRoute} project-list read started before creation cannot overwrite the created project`, async () => {
    const { document } = createInteractiveRendererDom();
    const staleRead = createDeferred();
    const createdProject = {
      id: `created-${eventRoute}`,
      name: `Created ${eventRoute}`,
      status: 'watching',
      files: [],
    };
    const handlers = {};
    const noOp = () => {};
    let projectReads = 0;
    const renderer = loadRendererHelpers(document, { crate: {
      createProject: async () => createdProject,
      getProjects: async () => {
        projectReads += 1;
        if (projectReads === 1) return staleRead.promise;
        return [createdProject];
      },
      onFilesUpdated: handler => { handlers.files = handler; },
      onProjectUpdated: handler => { handlers.project = handler; },
      onPendingFilesUpdated: handler => { handlers.pending = handler; },
      onPackageTrigger: handler => { handlers.package = handler; },
      onFigmaAuthError: noOp,
      onFigmaScanStarted: noOp,
      onFigmaScanComplete: noOp,
      onFigmaScanError: noOp,
    } });
    renderer.setupMainProcessListeners();
    document.querySelector('#input-project-name').value = createdProject.name;

    const eventResult = handlers[eventRoute]({ projectId: createdProject.id });
    await renderer.createProject();
    assert.equal(vm.runInContext('state.selectedProjectId', renderer), createdProject.id);

    staleRead.resolve([]);
    if (eventResult && typeof eventResult.then === 'function') await eventResult;
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(
      JSON.parse(vm.runInContext('JSON.stringify(state.projects.map(project => project.id))', renderer)),
      [createdProject.id]
    );
    assert.equal(vm.runInContext('state.selectedProjectId', renderer), createdProject.id);
  });
}

for (const eventRoute of ['files', 'project', 'pending', 'package']) {
  test(`${eventRoute} project-list read cannot hide terminal project-creation recovery`, async () => {
    const { document, elements } = createInteractiveRendererDom();
    const staleRead = createDeferred();
    const handlers = {};
    const noOp = () => {};
    let projectReads = 0;
    const renderer = loadRendererHelpers(document, { crate: {
      createProject: async () => null,
      getProjects: async () => {
        projectReads += 1;
        if (projectReads === 1) return staleRead.promise;
        return [];
      },
      onFilesUpdated: handler => { handlers.files = handler; },
      onProjectUpdated: handler => { handlers.project = handler; },
      onPendingFilesUpdated: handler => { handlers.pending = handler; },
      onPackageTrigger: handler => { handlers.package = handler; },
      onFigmaAuthError: noOp,
      onFigmaScanStarted: noOp,
      onFigmaScanComplete: noOp,
      onFigmaScanError: noOp,
    } });
    renderer.setupMainProcessListeners();
    renderer.showNewProjectForm();
    document.querySelector('#input-project-name').value = `Unresolved ${eventRoute}`;

    const eventResult = handlers[eventRoute]({ projectId: `unresolved-${eventRoute}` });
    await renderer.createProject();
    assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');

    staleRead.resolve([{ id: 'stale-project', name: 'Stale', status: 'watching', files: [] }]);
    if (eventResult && typeof eventResult.then === 'function') await eventResult;
    await new Promise(resolve => setImmediate(resolve));
    renderer.renderProjects();

    assert.equal(vm.runInContext('projectCreationPhase', renderer), 'unresolved');
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state.projects)', renderer)), []);
    assert.equal(elements['new-project-form'].classList.contains('hidden'), false);
    assert.equal(elements['projects-list'].classList.contains('hidden'), true);
    assert.equal(elements['btn-create-project'].textContent, 'Restart Crate to continue');
    assert.match(elements['project-creation-status'].textContent, /Restart Crate before trying again/);
  });
}

test('renderer security policy permits only local and bounded data URL file visuals', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';

  assert.match(policy, /default-src 'self';/);
  assert.match(policy, /img-src 'self' data:;/);
  assert.equal(/(?:script-src|connect-src)[^;]*data:/.test(policy), false);
});

test('responsive shell keeps navigation aligned and Settings surface scroll-complete', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

  assert.match(css, /#tab-settings\.active\s*\{(?=[^}]*min-width:\s*800px;)(?=[^}]*grid-template-columns:\s*minmax\(300px, 0\.8fr\)\s+minmax\(420px, 1\.2fr\);)[^}]*\}/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*\.app-sidebar\s*\{(?=[^}]*display:\s*grid;)(?=[^}]*grid-template-columns:\s*minmax\(0, 1fr\)\s+auto;)(?=[^}]*"brand brand"\s*"primary support";)[^}]*\}/);
  assert.match(css, /\.app-tabs,\s*\.app-tabs-secondary\s*\{(?=[^}]*flex-direction:\s*row;)(?=[^}]*flex-wrap:\s*nowrap;)[^}]*\}/);
  assert.match(css, /\.app-sidebar\s*>\s*\.app-tabs:not\(\.app-tabs-secondary\)\s*\{(?=[^}]*grid-area:\s*primary;)[^}]*\}/);
  assert.match(css, /\.app-sidebar\s*>\s*\.app-tabs-secondary\s*\{(?=[^}]*grid-area:\s*support;)(?=[^}]*margin-top:\s*0;)[^}]*\}/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*#tab-settings\.active\s*\{(?=[^}]*min-width:\s*0;)(?=[^}]*grid-template-columns:\s*1fr;)[^}]*\}/);
  assert.match(css, /\.project-dashboard,\s*\.asset-review-workspace\s*\{[^}]*min-width:\s*640px;/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*#tab-current-project\.active\s*\{[^}]*min-width:\s*680px;/);
});

test('Package Review traps keyboard focus, cancels with Escape, and restores its opener', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'keyboard-package-review',
    name: 'Keyboard Package Review',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Keyboard.ai', ext: '.ai' }],
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000301',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  };
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => review,
    getProjects: async () => [project],
    selectOutputFolder: async () => null,
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-package'].focus();
  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(document.activeElement, elements['btn-back-package']);
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
  assert.equal(elements['app-sidebar'].getAttribute('aria-hidden'), 'true');
  assert.equal(elements['app-main'].getAttribute('aria-hidden'), 'true');

  elements['btn-confirm-package'].focus();
  const forwardTab = {
    type: 'keydown',
    key: 'Tab',
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-package'].dispatchEvent(forwardTab);
  assert.equal(forwardTab.defaultPrevented, true);
  assert.equal(document.activeElement, elements['btn-back-package']);

  const reverseTab = {
    type: 'keydown',
    key: 'Tab',
    shiftKey: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-package'].dispatchEvent(reverseTab);
  assert.equal(reverseTab.defaultPrevented, true);
  assert.equal(document.activeElement, elements['btn-confirm-package']);

  const escape = {
    type: 'keydown',
    key: 'Escape',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-package'].dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(elements['app-sidebar'].getAttribute('aria-hidden'), undefined);
  assert.equal(elements['app-main'].getAttribute('aria-hidden'), undefined);
  assert.equal(document.activeElement, elements['btn-package']);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(document.activeElement, elements['btn-back-package']);
});

test('notification Package Review Change Selection activates Current Project and opens Review Assets', async () => {
  const { document, elements, tabs } = createInteractiveRendererDom();
  const project = {
    id: 'package-review-change-selection',
    name: 'Package Review Change Selection',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Selection.ai', ext: '.ai', projectRole: 'source', protectedSource: true }],
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000302',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  };
  let packageTrigger;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => review,
    getProjects: async () => [project],
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);
  renderer.setupEventListeners();
  renderer.setupMainProcessListeners();
  const assetReviewWorkspace = document.querySelector('#asset-review-workspace');
  const projectDashboard = document.querySelector('#project-dashboard');
  const assetReviewHeading = document.querySelector('#asset-review-heading');
  assetReviewWorkspace.classList.add('hidden');
  tabs.forEach(tab => tab.classList.toggle('active', tab.dataset.tab === 'settings'));
  document.querySelector('#tab-projects').classList.remove('active');
  document.querySelector('#tab-settings').classList.add('active');
  document.querySelector('#tab-current-project').classList.remove('active');

  await packageTrigger({ projectId: project.id });
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(assetReviewWorkspace.classList.contains('hidden'), true);

  elements['btn-cancel-package'].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(elements['modal-package'].classList.contains('hidden'), true);
  assert.equal(tabs.find(tab => tab.dataset.tab === 'current-project').classList.contains('active'), true);
  assert.equal(tabs.find(tab => tab.dataset.tab === 'settings').classList.contains('active'), false);
  assert.equal(document.querySelector('#tab-current-project').classList.contains('active'), true);
  assert.equal(document.querySelector('#tab-settings').classList.contains('active'), false);
  assert.equal(projectDashboard.classList.contains('hidden'), true);
  assert.equal(assetReviewWorkspace.classList.contains('hidden'), false);
  assert.equal(document.activeElement, assetReviewHeading);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
});

test('package limit dialog traps keyboard focus, dismisses with Escape, and cleans up listeners', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.setupEventListeners();
  elements['btn-package'].focus();
  vm.runInContext(`state.packageReviewToken = '00000000-0000-4000-8000-000000000401'`, renderer);

  renderer.showPackageLimitModal({ packageLimit: 25, daysLeft: 2 });

  assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
  assert.equal(document.activeElement, elements['btn-dismiss-upgrade']);
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), false);
  for (const id of [
    'modal-package',
    'modal-progress',
    'modal-success',
    'modal-delete-confirm',
    'modal-edit-figma-link',
    'modal-clear-all',
    'modal-v2-results',
  ]) {
    assert.equal(elements[id].classList.contains('hidden'), true, `${id} must be hidden`);
  }
  assert.equal(elements['app-sidebar'].inert, true);
  assert.equal(elements['app-main'].inert, true);
  assert.equal(elements['modal-upgrade'].listeners.keydown.length, 1);

  for (const shiftKey of [false, true]) {
    const tab = {
      type: 'keydown',
      key: 'Tab',
      shiftKey,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    elements['modal-upgrade'].dispatchEvent(tab);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(document.activeElement, elements['btn-dismiss-upgrade']);
  }

  const escape = {
    type: 'keydown',
    key: 'Escape',
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  elements['modal-upgrade'].dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), true);
  assert.equal(elements['modal-upgrade'].listeners.keydown.length, 0);
  assert.equal(elements['app-sidebar'].inert, false);
  assert.equal(elements['app-main'].inert, false);
  assert.equal(document.activeElement, elements['btn-package']);

  renderer.showPackageLimitModal({ packageLimit: 25, daysLeft: 2 }, elements['btn-package']);
  assert.equal(elements['modal-upgrade'].listeners.keydown.length, 1);
  elements['btn-dismiss-upgrade'].click();
  assert.equal(elements['modal-upgrade'].listeners.keydown.length, 0);
  assert.equal(document.activeElement, elements['btn-package']);
});

test('package limit dialog refuses to replace an already visible blocking modal', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  elements['modal-package'].classList.remove('hidden');
  elements['modal-success'].classList.remove('hidden');
  elements['modal-v2-results'].classList.remove('hidden');
  vm.runInContext(`state.packageReviewToken = '00000000-0000-4000-8000-000000000401'`, renderer);

  renderer.showPackageLimitModal({ packageLimit: 25, daysLeft: 2 });

  assert.equal(vm.runInContext('state.packageReviewToken', renderer), '00000000-0000-4000-8000-000000000401');
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-success'].classList.contains('hidden'), false);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), false);
});

test('renderer recovers rejected IPC and typed package errors in the same modal with fresh tokens', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'package-error-recovery',
    name: 'Package Error Recovery',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'Recovery.ai', ext: '.ai' }],
  };
  const reviews = [1, 2, 3].map(index => ({
    token: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
  }));
  let prepareCalls = 0;
  let packageCalls = 0;
  const renderer = loadRendererHelpers(document, { crate: {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => reviews[prepareCalls++],
    getProjects: async () => [project],
    packageProject: async () => {
      packageCalls++;
      assert.equal(elements['btn-confirm-package'].disabled, true);
      if (packageCalls === 1) throw new Error('synthetic rejected package IPC');
      return { error: 'package_write_failed' };
    },
  } });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);

  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  await renderer.confirmPackage();

  assert.equal(packageCalls, 1);
  assert.equal(prepareCalls, 2);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['modal-package-review-message'].textContent, 'Packaging could not finish. Review the files and try again.');
  assert.equal(elements['modal-package-review-message'].focused, true);
  assert.equal(elements['btn-confirm-package'].disabled, false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), reviews[1].token);

  await renderer.confirmPackage();

  assert.equal(packageCalls, 2);
  assert.equal(prepareCalls, 3);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-package'].classList.contains('hidden'), false);
  assert.equal(elements['btn-confirm-package'].disabled, false);
  assert.equal(vm.runInContext('state.packageReviewToken', renderer), reviews[2].token);
});

test('Package Details remains collapsed by default', () => {
  const { document, elements } = createPackageDetailsDom();
  const renderer = loadRendererHelpers(document);
  elements['package-details'].open = true;

  renderer.renderPackageDetails({ copiedCount: 1, embeddedCount: 1, errors: [] });

  assert.equal(elements['package-details'].open, false);
});

test('Package Details stays hidden when disabled in settings', () => {
  const { document, elements } = createPackageDetailsDom();
  const renderer = loadRendererHelpers(document);

  vm.runInContext('state.settings.showPackageDetails = false', renderer);
  renderer.renderPackageDetails({
    copiedCount: 1,
    embeddedCount: 0,
    errors: ['Could not inspect embedded media in Presentation1.pptx.'],
  });

  assert.equal(elements['package-details'].classList.contains('hidden'), true);
  assert.equal(elements['package-details-issues'].children.length, 0);
});

test('Pending-only live session renders active review state instead of empty tracking copy', () => {
  const elements = {
    'pending-section': createElementStub(),
    'pending-file-list': createElementStub(),
    'file-list': createElementStub(),
  };
  const renderer = loadRendererHelpers(createDocumentStub(elements));
  const project = {
    id: 'project-pending-only',
    files: [],
    pendingFiles: [{
      path: '/Users/example/Desktop/IMG_5331.JPG',
      name: 'IMG_5331.JPG',
      ext: '.jpg',
      source: 'ai-linked',
      captureState: 'needs-save',
      captureReason: 'linked-asset-observed',
      captureEvidence: {
        state: 'needs-save',
        reason: 'linked-asset-observed',
        source: 'ai-linked',
        needsSave: true,
        appFamily: 'illustrator',
        sourceName: 'layout.ai',
        relationship: 'source-linked',
      },
    }],
  };

  renderer.renderPendingFiles(project);
  renderer.renderFileList(project.files, { hasActiveCandidates: true });

  assert.equal(elements['pending-section'].classList.contains('hidden'), false);
  assert.equal(elements['pending-file-list'].children.length, 1);
  const pendingText = getElementTreeText(elements['pending-file-list'].children[0]);
  assert.equal(pendingText.includes('Save to make package-ready'), true);
  assert.equal(pendingText.includes('provenance'), false);
  assert.equal(pendingText.includes('lsof'), false);
  assert.equal(elements['file-list'].innerHTML.includes('No package-ready files.'), true);
  assert.equal(elements['file-list'].innerHTML.includes('No files tracked yet'), false);
});

test('Needs-save live candidates render when package-ready files already exist', () => {
  const elements = {
    'pending-section': createElementStub(),
    'pending-file-list': createElementStub(),
    'file-list': createElementStub(),
  };
  const renderer = loadRendererHelpers(createDocumentStub(elements));
  const project = {
    id: 'project-accepted-plus-live',
    files: [{
      path: '/Users/example/Desktop/Bris Invitation-03 copy.ai',
      name: 'Bris Invitation-03 copy.ai',
      ext: '.ai',
      source: 'manual-browse',
    }],
    pendingFiles: [{
      path: '/Users/example/Desktop/IMG_5331.JPG',
      name: 'IMG_5331.JPG',
      ext: '.jpg',
      source: 'ai-linked',
      captureState: 'needs-save',
      captureReason: 'linked-asset-observed',
      captureEvidence: {
        state: 'needs-save',
        reason: 'linked-asset-observed',
        source: 'ai-linked',
        needsSave: true,
        appFamily: 'illustrator',
        sourceName: 'Bris Invitation-03 copy.ai',
        relationship: 'source-linked',
      },
    }],
  };

  renderer.renderPendingFiles(project);
  renderer.renderFileList(project.files, { hasActiveCandidates: true });

  assert.equal(elements['pending-section'].classList.contains('hidden'), false);
  assert.equal(elements['pending-file-list'].children.length, 1);
  const pendingText = getElementTreeText(elements['pending-file-list'].children[0]);
  assert.equal(pendingText.includes('IMG_5331.JPG'), true);
  assert.equal(pendingText.includes('Save to make package-ready'), true);
  assert.equal(pendingText.includes('provenance'), false);
  assert.equal(pendingText.includes('lsof'), false);
  assert.equal(elements['file-list'].children.length, 1);
  assert.equal(getElementTreeText(elements['file-list'].children[0]).includes('Bris Invitation-03 copy.ai'), true);
  assert.equal(elements['file-list'].innerHTML.includes('No files tracked yet'), false);
});

test('renderer binds primary controls before startup IPC resolves', () => {
  const { document, elements } = createInteractiveRendererDom();
  const neverResolves = new Promise(() => {});
  const crateBridge = {
    getProjects: () => neverResolves,
    getSettings: async () => ({ namingTemplate: '{Project}_{Date}' }),
    getUsage: async () => ({ packagesThisMonth: 0 }),
    onFilesUpdated: () => {},
    onProjectUpdated: () => {},
    onPackageTrigger: () => {},
    onPendingFilesUpdated: () => {},
    onFigmaAuthError: () => {},
    onFigmaScanStarted: () => {},
    onFigmaScanComplete: () => {},
    onFigmaScanError: () => {},
  };

  loadRendererHelpers(document, { crate: crateBridge });
  assert.equal(typeof document.listeners.DOMContentLoaded, 'function');

  document.listeners.DOMContentLoaded();

  assert.equal(elements['btn-start-project'].listeners.click.length, 1);
  assert.equal(elements['btn-add-project'].listeners.click.length, 1);
  assert.equal(elements['btn-v2-browse'].listeners.click.length, 1);

  document.querySelector('#new-project-form');
  document.querySelector('#projects-list');
  document.querySelector('#projects-empty');
  elements['new-project-form'].classList.add('hidden');
  elements['projects-list'].classList.add('hidden');
  elements['btn-start-project'].click();

  assert.equal(elements['projects-empty'].classList.contains('hidden'), true);
  assert.equal(elements['projects-list'].classList.contains('hidden'), true);
  assert.equal(elements['new-project-form'].classList.contains('hidden'), false);
  assert.equal(elements['input-project-name'].focused, true);
});

test('renderer shows the authoritative package quota in Settings, sidebar, and limit dialog', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document);
  vm.runInContext(`state.usage = {
    packagesThisMonth: 10,
    packageLimit: 25,
    planId: 'closed-beta',
    planName: 'Closed beta'
  }`, renderer);

  renderer.renderSettingsControls();
  renderer.renderFooter();
  renderer.showPackageLimitModal({ daysLeft: 12, packageLimit: 25 });

  assert.equal(elements['plan-title'].textContent, 'Package usage');
  assert.equal(elements['plan-info'].textContent, '25 packages/month \u00B7 10/25 used');
  assert.equal(elements['plan-badge'].textContent, 'Beta tester');
  assert.equal(elements['sidebar-plan-title'].textContent, 'Package usage');
  assert.equal(elements['footer-usage'].textContent, '10 of 25 packages used this month');
  assert.equal(elements['upgrade-title'].textContent, "You've used all 25 packages");
  assert.equal(elements['upgrade-days-left'].textContent, '12');
  assert.equal(elements['modal-upgrade'].classList.contains('hidden'), false);
});

test('Quick Package drop uses preload File handling while Browse keeps its existing path flow', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const neverResolves = new Promise(() => {});
  const droppedFile = { name: 'Synthetic Deck.pptx' };
  const ignoredDroppedFile = { name: 'Ignored Second Deck.pptx' };
  Object.defineProperty(droppedFile, 'path', {
    get() { throw new Error('renderer must not read File.path'); },
  });
  const droppedFiles = [];
  const browsedPaths = [];
  let usageRequests = 0;
  const browsePath = '/private/tmp/crate-synthetic/Browsed Deck.pptx';
  const packageResult = {
    success: true,
    masterFile: '/private/tmp/crate-synthetic/Synthetic Deck.pptx',
    assetsFound: 0,
    assetsCopied: 0,
    assetsMissing: [],
    outputDir: '/private/tmp/crate-synthetic/Synthetic Deck_2026-07-14',
    files: [],
  };
  const crateBridge = {
    getProjects: () => neverResolves,
    getSettings: async () => ({ namingTemplate: '{Project}_{Date}' }),
    getUsage: async () => {
      usageRequests += 1;
      return { packagesThisMonth: usageRequests };
    },
    v2PackageDroppedFile: async file => {
      droppedFiles.push(file);
      return packageResult;
    },
    v2BrowseFile: async () => browsePath,
    v2PackageFile: async filePath => {
      browsedPaths.push(filePath);
      return { ...packageResult, masterFile: browsePath };
    },
    onFilesUpdated: () => {},
    onProjectUpdated: () => {},
    onPackageTrigger: () => {},
    onPendingFilesUpdated: () => {},
    onFigmaAuthError: () => {},
    onFigmaScanStarted: () => {},
    onFigmaScanComplete: () => {},
    onFigmaScanError: () => {},
  };

  loadRendererHelpers(document, { crate: crateBridge });
  document.listeners.DOMContentLoaded();
  await new Promise(setImmediate); // Allow the authenticated startup check to reach the data requests.
  const startupUsageRequests = usageRequests;

  const dropHandlers = elements['v2-drop-zone'].listeners.drop;
  assert.equal(dropHandlers.length, 1);
  await dropHandlers[0]({
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [droppedFile, ignoredDroppedFile] },
  });

  assert.equal(droppedFiles.length, 1);
  assert.equal(droppedFiles[0], droppedFile);
  assert.deepEqual(browsedPaths, []);
  assert.equal(usageRequests, startupUsageRequests + 1);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), false);

  elements['modal-v2-results'].classList.add('hidden');

  const browseHandlers = elements['btn-v2-browse'].listeners.click;
  assert.equal(browseHandlers.length, 1);
  await browseHandlers[0]();

  assert.deepEqual(browsedPaths, [browsePath]);
  assert.equal(usageRequests, startupUsageRequests + 2);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), false);
});

test('Quick Package clears progress and permits retry after rejected drop or Browse IPC', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const neverResolves = new Promise(() => {});
  const droppedFile = { name: 'Synthetic Retry Deck.pptx' };
  let dropAttempts = 0;
  let browseAttempts = 0;
  const browsePath = '/private/tmp/crate-synthetic/Browsed Retry Deck.pptx';
  const packageResult = {
    success: true,
    masterFile: '/private/tmp/crate-synthetic/Synthetic Retry Deck.pptx',
    assetsFound: 0,
    assetsCopied: 0,
    assetsMissing: [],
    outputDir: '/private/tmp/crate-synthetic/Synthetic Retry Deck_2026-07-14',
    files: [],
  };
  const crateBridge = {
    getProjects: () => neverResolves,
    getSettings: async () => ({ namingTemplate: '{Project}_{Date}' }),
    getUsage: async () => ({ packagesThisMonth: 1 }),
    v2PackageDroppedFile: async () => {
      dropAttempts += 1;
      if (dropAttempts === 1) throw new Error('synthetic drop IPC rejection');
      return packageResult;
    },
    v2BrowseFile: async () => browsePath,
    v2PackageFile: async () => {
      browseAttempts += 1;
      if (browseAttempts === 1) throw new Error('synthetic Browse IPC rejection');
      return { ...packageResult, masterFile: browsePath };
    },
    onFilesUpdated: () => {},
    onProjectUpdated: () => {},
    onPackageTrigger: () => {},
    onPendingFilesUpdated: () => {},
    onFigmaAuthError: () => {},
    onFigmaScanStarted: () => {},
    onFigmaScanComplete: () => {},
    onFigmaScanError: () => {},
  };

  loadRendererHelpers(document, { crate: crateBridge });
  document.listeners.DOMContentLoaded();

  const dropHandler = elements['v2-drop-zone'].listeners.drop[0];
  const dropEvent = {
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [droppedFile] },
  };

  await dropHandler(dropEvent);

  assert.equal(dropAttempts, 1);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);

  await dropHandler(dropEvent);

  assert.equal(dropAttempts, 2);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), false);

  elements['modal-v2-results'].classList.add('hidden');
  const browseHandler = elements['btn-v2-browse'].listeners.click[0];

  await browseHandler();

  assert.equal(browseAttempts, 1);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), true);

  await browseHandler();

  assert.equal(browseAttempts, 2);
  assert.equal(elements['modal-progress'].classList.contains('hidden'), true);
  assert.equal(elements['modal-v2-results'].classList.contains('hidden'), false);
});

test('renderer coalesces a synchronous file-event burst into one visible refresh', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const deferred = createDeferred();
  const handlers = {};
  const project = { id: 'burst-project', name: 'Burst', status: 'watching', files: [] };
  let projectReads = 0;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: () => {
      projectReads += 1;
      return deferred.promise;
    },
    onFilesUpdated: handler => { handlers.files = handler; },
    onProjectUpdated: handler => { handlers.project = handler; },
    onPendingFilesUpdated: handler => { handlers.pending = handler; },
    onPackageTrigger: handler => { handlers.package = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  vm.runInContext('state.projects = [];', renderer);
  renderer.setupMainProcessListeners();

  for (let index = 0; index < 10; index += 1) handlers.files({ projectId: project.id });
  assert.equal(projectReads, 1);

  deferred.resolve([project]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projectReads, 1);
  assert.equal(elements['project-rows'].children.length, 1);
});

test('Focus fix: a project update during a project read gets one follow-up read, so a newer Changed is not stranded', async () => {
  const { document } = createInteractiveRendererDom();
  const handlers = {};
  const reads = [];
  const project = { id: 'overlap-project', name: 'Overlap', status: 'watching', files: [] };
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: () => {
      const read = createDeferred();
      reads.push(read);
      return read.promise;
    },
    onFilesUpdated: handler => { handlers.files = handler; },
    onProjectUpdated: handler => { handlers.project = handler; },
    onPendingFilesUpdated: handler => { handlers.pending = handler; },
    onPackageTrigger: noOp,
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } });
  vm.runInContext('state.projects = [];', renderer);
  renderer.setupMainProcessListeners();

  // A file event starts a read; an update delivered in that same turn was
  // sent before the read and joins it.  Main then commits a Figma change and
  // says so in a later turn, while that read is still in flight.
  handlers.files({ projectId: project.id });
  handlers.pending({ projectId: project.id });
  assert.equal(reads.length, 1);
  await new Promise(resolve => setImmediate(resolve));
  const joined = renderer.refreshProjectState(project.id);
  assert.equal(renderer.refreshProjectState(project.id), joined, 'callers meanwhile share the one follow-up');
  handlers.project({ projectId: project.id });
  assert.equal(reads.length, 1, 'no second read while the first is in flight');

  reads[0].resolve([{ ...project, figmaMarker: 'before-change' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2, 'one follow-up read after the older one');
  reads[1].resolve([{ ...project, figmaMarker: 'changed' }]);
  assert.equal(await joined, true, 'the joined caller gets the follow-up read');
  assert.equal(vm.runInContext('state.projects[0].figmaMarker', renderer), 'changed');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2, 'and nothing more');
});

test('renderer reconciles unchanged asset rows and restores Review Assets view state', async () => {
  const { document, elements } = createInteractiveRendererDom();
  elements['asset-review-search'].id = 'asset-review-search';
  const assets = index => ({
    name: `Synthetic_${index}.png`,
    ext: '.png',
    appFamily: 'figma',
    assetOrigin: 'added',
    projectRole: 'asset',
    visualIdentity: `visual-${index}`,
    visualRevision: `revision-${index}`,
  });
  const project = {
    id: 'identity-project',
    name: 'Identity Project',
    status: 'watching',
    files: [assets(1), assets(2), assets(3)],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  let workspace = { projectId: project.id, files: project.files, pendingFiles: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      getAssetWorkspace: async () => workspace,
    },
  });
  vm.runInContext(`state.projects = [${JSON.stringify(project)}]; state.selectedProjectId = '${project.id}'; state.assetReviewOpen = true; state.assetReviewFilter = 'added'; state.assetReviewQuery = 'Synthetic';`, renderer);
  document.querySelector('#tab-projects').classList.remove('active');
  document.querySelector('#tab-current-project').classList.add('active');
  await renderer.renderFiles();

  const firstRow = elements['added-assets-list'].children[0];
  const firstVisual = firstRow.children[0];
  elements['app-content'].scrollTop = 317;
  elements['asset-review-search'].value = 'Synthetic';
  elements['asset-review-search'].focus();

  const updatedProject = JSON.parse(JSON.stringify(project));
  updatedProject.files[1].name = 'Synthetic_2_Updated.png';
  updatedProject.files[1].visualRevision = 'revision-2-updated';
  updatedProject.files.push(assets(4));
  workspace = { projectId: project.id, files: updatedProject.files, pendingFiles: [] };
  vm.runInContext(`state.projects = [${JSON.stringify(updatedProject)}]`, renderer);
  await renderer.renderFiles();

  assert.equal(elements['added-assets-list'].children.length, 4);
  assert.equal(elements['added-assets-list'].children[0], firstRow);
  assert.equal(elements['added-assets-list'].children[0].children[0], firstVisual);
  assert.notEqual(elements['added-assets-list'].children[1], firstRow);
  assert.equal(elements['app-content'].scrollTop, 317);
  assert.equal(document.activeElement, elements['asset-review-search']);
  assert.equal(vm.runInContext('state.assetReviewOpen', renderer), true);
  assert.equal(vm.runInContext('state.assetReviewFilter', renderer), 'added');
  assert.equal(vm.runInContext('state.assetReviewQuery', renderer), 'Synthetic');
});

test('renderer acknowledges Add Files immediately and suppresses duplicate in-flight actions', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const deferred = createDeferred();
  let addCalls = 0;
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: () => {
        addCalls += 1;
        return deferred.promise;
      },
    },
  });
  vm.runInContext("state.selectedProjectId = 'action-project'; state.projects = [{ id: 'action-project', name: 'Action Project', status: 'watching', files: [] }];", renderer);
  renderer.setupEventListeners();

  const event = { type: 'click', currentTarget: elements['btn-add-files'] };
  elements['btn-add-files'].dispatchEvent(event);
  elements['btn-add-files'].dispatchEvent(event);

  assert.equal(addCalls, 1);
  assert.equal(elements['btn-add-files'].disabled, true);
  assert.equal(elements['btn-add-files'].textContent, 'Adding…');
  assert.equal(elements['btn-add-files'].getAttribute('aria-busy'), 'true');

  deferred.resolve(null);
  await deferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['btn-add-files'].disabled, false);
  assert.equal(elements['btn-add-files'].textContent, '+ Add Files');
  assert.equal(elements['btn-add-files'].getAttribute('aria-busy'), 'false');
});

test('renderer reports a partial Add Files scan failure and clears busy state', async () => {
  const { document, elements } = createInteractiveRendererDom();
  let addCalls = 0;
  const project = { id: 'partial-add-project', name: 'Partial Add Project', status: 'watching', files: [], pendingFiles: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: async () => {
        addCalls += 1;
        return {
          success: false,
          error: 'add_files_partial_scan_failure',
          failedCount: 1,
          files: [],
        };
      },
      getProjects: async () => [project],
      getAssetWorkspace: async () => ({ projectId: project.id, files: [], pendingFiles: [] }),
    },
  });
  vm.runInContext("state.selectedProjectId = 'partial-add-project'; state.projects = [{ id: 'partial-add-project', name: 'Partial Add Project', status: 'watching', files: [], pendingFiles: [] }];", renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(addCalls, 1);
  assert.equal(elements['toast-message'].textContent, '1 file could not be scanned. Successful files were kept.');
  assert.equal(elements['btn-add-files'].disabled, false);
  assert.equal(elements['btn-add-files'].textContent, '+ Add Files');
  assert.equal(elements['btn-add-files'].getAttribute('aria-busy'), 'false');
});

test('renderer clears Add Files busy state after an IPC error', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: async () => { throw new Error('synthetic Add Files error'); },
    },
  });
  vm.runInContext("state.selectedProjectId = 'error-add-project'; state.projects = [{ id: 'error-add-project', name: 'Error Add Project', status: 'watching', files: [], pendingFiles: [] }];", renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(elements['toast-message'].textContent, 'Crate could not add files. Try again.');
  assert.equal(elements['btn-add-files'].disabled, false);
  assert.equal(elements['btn-add-files'].textContent, '+ Add Files');
  assert.equal(elements['btn-add-files'].getAttribute('aria-busy'), 'false');
});

test('renderer fences a late Add Files reconciliation after a project switch', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const addResult = createDeferred();
  const refreshResult = createDeferred();
  const oldProject = { id: 'late-add-project', name: 'Late Add Project', status: 'watching', files: [] };
  const cancelCalls = [];
  let refreshCalls = 0;
  const renderer = loadRendererHelpers(document, {
    crypto: { randomUUID: () => 'late-add-operation' },
    crate: {
      addFiles: () => addResult.promise,
      cancelAddFiles: (...args) => { cancelCalls.push(args); return Promise.resolve(true); },
      getProjects: () => {
        refreshCalls += 1;
        return refreshResult.promise;
      },
    },
  });
  vm.runInContext(`
    state.projects = [${JSON.stringify(oldProject)}];
    state.selectedProjectId = '${oldProject.id}';
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  addResult.resolve([oldProject]);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshCalls, 1);

  renderer.setSelectedProject('newly-selected-project');
  refreshResult.resolve([{ ...oldProject, files: [{ path: '/stale/late.png' }] }]);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('state.projects', renderer))), [oldProject]);
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), 'newly-selected-project');
  assert.equal(cancelCalls.length, 1);
  assert.deepEqual(cancelCalls[0], [oldProject.id, 'late-add-operation']);
});

test('renderer bounds a stuck Add Files refresh and fences its late response', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const refreshResult = createDeferred();
  const oldProject = { id: 'stuck-refresh-project', name: 'Stuck Refresh Project', status: 'watching', files: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: async () => [oldProject],
      getProjects: () => refreshResult.promise,
    },
  }, {
    setTimeout: (callback, delay, ...args) => setTimeout(callback, delay === 12000 ? 5 : delay, ...args),
    clearTimeout,
  });
  vm.runInContext(`
    state.projects = [${JSON.stringify(oldProject)}];
    state.selectedProjectId = '${oldProject.id}';
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(elements['btn-add-files'].disabled, false);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('state.projects', renderer))), [oldProject]);

  refreshResult.resolve([{ ...oldProject, files: [{ path: '/stale/refresh.png' }] }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('state.projects', renderer))), [oldProject]);
});

test('renderer bounds a stuck Add Files render and fences its late workspace response', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const workspaceResult = createDeferred();
  const oldProject = { id: 'stuck-render-project', name: 'Stuck Render Project', status: 'watching', files: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: async () => [oldProject],
      getProjects: async () => [oldProject],
      getAssetWorkspace: () => workspaceResult.promise,
      cancelAddFiles: () => Promise.resolve(true),
    },
  }, {
    setTimeout: (callback, delay, ...args) => setTimeout(callback, delay === 12000 ? 5 : delay, ...args),
    clearTimeout,
  });
  vm.runInContext(`
    state.projects = [${JSON.stringify(oldProject)}];
    state.selectedProjectId = '${oldProject.id}';
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(elements['btn-add-files'].disabled, false);

  renderer.setSelectedProject('newly-selected-render-project');
  workspaceResult.resolve({ projectId: oldProject.id, files: [], pendingFiles: [] });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(vm.runInContext('state.selectedProjectId', renderer), 'newly-selected-render-project');
  assert.notEqual(vm.runInContext('state.assetWorkspace?.projectId', renderer), oldProject.id);
});

test('Add Files decision reconciliation uses the render-cached workspace before opening the real modal', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const secondWorkspaceCall = createDeferred();
  const project = {
    id: 'cached-decision-add-project',
    name: 'Cached Decision Add Project',
    status: 'watching',
    files: [
      { name: 'Working.ai', path: '/synthetic/Working.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Existing.png', path: '/synthetic/Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const workspace = {
    projectId: project.id,
    files: project.files.map(file => ({
      ...file,
      protectedSource: file.projectRole === 'source',
      excluded: false,
      visualIdentity: file.path,
      visualRevision: 'revision-1',
    })),
    pendingFiles: [],
  };
  let workspaceCalls = 0;
  const renderer = loadRendererHelpers(document, {
    crate: {
      addFiles: async () => [project],
      getProjects: async () => [project],
      getAssetWorkspace: async () => {
        workspaceCalls += 1;
        return workspaceCalls === 1 ? workspace : secondWorkspaceCall.promise;
      },
    },
  }, {
    setTimeout: (callback, delay, ...args) => setTimeout(callback, delay === 12000 ? 20 : delay, ...args),
    clearTimeout,
  });
  vm.runInContext(`
    state.projects = [${JSON.stringify(project)}];
    state.selectedProjectId = '${project.id}';
  `, renderer);
  renderer.setupEventListeners();

  elements['btn-add-files'].click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(workspaceCalls, 1);
  assert.equal(elements['modal-existing-assets'].classList.contains('hidden'), false);

  secondWorkspaceCall.resolve(workspace);
  await new Promise(resolve => setImmediate(resolve));
});

test('renderer acknowledges Start Watching immediately and suppresses duplicate toggles', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const deferred = createDeferred();
  let startCalls = 0;
  const project = { id: 'watch-action-project', name: 'Watch Action Project', status: 'paused', files: [] };
  const renderer = loadRendererHelpers(document, {
    crate: {
      startWatching: () => {
        startCalls += 1;
        return deferred.promise;
      },
      getProjects: async () => [project],
    },
  });
  vm.runInContext(`state.projects = [${JSON.stringify(project)}]`, renderer);
  renderer.renderProjects();
  const pill = elements['project-rows'].children[0].querySelector('.project-pill');

  pill.click();
  pill.click();

  assert.equal(startCalls, 1);
  assert.equal(pill.disabled, true);
  assert.equal(pill.textContent, 'Starting…');
  assert.equal(pill.getAttribute('aria-busy'), 'true');

  deferred.resolve();
  await deferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pill.disabled, false);
  assert.equal(pill.textContent, 'Start Watching');
  assert.equal(pill.getAttribute('aria-busy'), 'false');
});

test('renderer acknowledges Figma Scan Now immediately and suppresses duplicate scans', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const deferred = createDeferred();
  let scanCalls = 0;
  const renderer = loadRendererHelpers(document, {
    crate: {
      figmaScanNow: () => {
        scanCalls += 1;
        return deferred.promise;
      },
    },
  });
  renderer.setupEventListeners();

  elements['btn-figma-scan-now'].click();
  elements['btn-figma-scan-now'].click();

  assert.equal(scanCalls, 1);
  assert.equal(elements['btn-figma-scan-now'].disabled, true);
  assert.equal(elements['btn-figma-scan-now'].textContent, 'Scanning...');
  assert.equal(elements['btn-figma-scan-now'].getAttribute('aria-busy'), 'true');

  deferred.resolve({ triggered: 1 });
  await deferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['btn-figma-scan-now'].disabled, false);
  assert.equal(elements['btn-figma-scan-now'].textContent, 'Scan Now');
  assert.equal(elements['btn-figma-scan-now'].getAttribute('aria-busy'), 'false');
});

test('renderer acknowledges Package Review immediately and keeps its empty status box dimension-stable', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const deferred = createDeferred();
  let prepareCalls = 0;
  const project = {
    id: 'package-action-project',
    name: 'Package Action Project',
    status: 'watching',
    files: [{ name: 'Synthetic.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset' }],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000201',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    folderName: 'Package Action Project',
  };
  const scheduleTimeout = setTimeout;
  const renderer = loadRendererHelpers(document, {
    crate: {
      preScanSession: async () => null,
      preparePackageReview: () => {
        prepareCalls += 1;
        return deferred.promise;
      },
      getProjects: async () => [project],
    },
  }, {
    setTimeout: (...args) => {
      const timer = scheduleTimeout(...args);
      timer.unref?.();
      return timer;
    },
  });
  vm.runInContext(`state.selectedProjectId = '${project.id}'; state.projects = [${JSON.stringify(project)}];`, renderer);
  renderer.setupEventListeners();

  const event = { type: 'click', currentTarget: elements['btn-package'] };
  elements['btn-package'].dispatchEvent(event);
  elements['btn-package'].dispatchEvent(event);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(prepareCalls, 1);
  assert.equal(elements['btn-package'].disabled, true);
  assert.equal(elements['btn-package'].textContent, 'Preparing…');
  assert.equal(elements['btn-package'].getAttribute('aria-busy'), 'true');

  deferred.resolve(review);
  await deferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['btn-package'].disabled, false);
  assert.equal(elements['btn-package'].textContent, 'Package Project');
  assert.equal(elements['btn-package'].getAttribute('aria-busy'), 'false');

  const message = elements['modal-package-review-message'];
  assert.equal(message.classList.contains('hidden'), false);
  assert.equal(message.classList.contains('is-empty'), true);
});

test('renderer schedules visible preview work before lower-priority offscreen work', async () => {
  const calls = [];
  const renderer = loadRendererHelpers(createInteractiveRendererDom().document, {
    crate: {
      getFileVisual: async (...args) => {
        calls.push(args);
        return { kind: 'fallback' };
      },
    },
  });

  const offscreen = renderer.requestFileVisual('preview-project', 'offscreen', 'rev-offscreen', 10);
  const visible = renderer.requestFileVisual('preview-project', 'visible', 'rev-visible', 0);
  const nearby = renderer.requestFileVisual('preview-project', 'nearby', 'rev-nearby', 5);
  await Promise.all([offscreen, visible, nearby]);

  assert.deepEqual(calls.map(call => call[1]), ['visible', 'nearby', 'offscreen']);
});

test('full-window welcome requires an account even with existing projects or a remembered identity', () => {
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document);
  const welcome = document.querySelector('#account-welcome');
  welcome.classList.add('hidden');
  for (const stateName of ['unconfigured', 'checking', 'signed_out', 'waiting', 'verifying', 'expired', 'error', 'offline']) {
    renderer.stateName = stateName;
    vm.runInContext(`state.projects = [{id:'existing',name:'Existing',files:[]}]; accountStatus = { revision: 1, state: stateName, identity: {email:'pilot@example.test'}, canUseWorkspace: false, message: '' }; renderAccount();`, renderer);
    assert.equal(elements.app.classList.contains('account-onboarding'), true, stateName);
    assert.equal(elements['app-sidebar'].inert, true);
    assert.equal(elements['app-main'].inert, true);
  }
  vm.runInContext(`accountStatus = {revision:2,state:'signed_in',canUseWorkspace:true,identity:{email:'pilot@example.test'},message:''}; renderAccount();`, renderer);
  assert.equal(elements.app.classList.contains('account-onboarding'), false);
  assert.equal(elements['app-main'].inert, false);
  vm.runInContext(`accountStatus = {revision:3,state:'signed_out',canUseWorkspace:false,identity:null,message:''}; renderAccount();`, renderer);
  assert.equal(elements.app.classList.contains('account-onboarding'), true);
});
test('welcome has no anonymous bypass and remains the default before script initialization', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /welcome-local|Continue using local|sign-in is optional/i);
  assert.match(html, /id="app" class="account-onboarding"/);
  assert.match(html, /class="account-welcome"/);
});
test('signed-out startup does not request workspace data; sign-in loads it and logout rejects late startup data', async () => {
  const { document, elements } = createInteractiveRendererDom();
  let changed, reads = 0;
  const pending = createDeferred();
  const renderer = loadRendererHelpers(document, { crate: {
    getAccount: async () => ({revision:1,state:'signed_out',canUseWorkspace:false,identity:null,message:''}),
    onAccountChanged: callback => { changed = callback; },
    getProjects: () => { reads++; return pending.promise; },
    getSettings: async () => ({}), getUsage: async () => ({}), getFigmaStatus: async () => ({connected:false}),
    onFilesUpdated: () => {}, onProjectUpdated: () => {}, onPendingFilesUpdated: () => {}, onPackageTrigger: () => {}, onFigmaAuthError: () => {}, onFigmaScanStarted: () => {}, onFigmaScanComplete: () => {}, onFigmaScanError: () => {},
  }});
  await document.listeners.DOMContentLoaded();
  assert.equal(reads, 0);
  changed({revision:2,state:'signed_in',canUseWorkspace:true,identity:{id:'a',email:'pilot@example.test'},message:''});
  assert.equal(reads, 1);
  changed({revision:3,state:'signed_out',canUseWorkspace:false,identity:null,message:''});
  pending.resolve([{id:'late-project',files:[]}]);
  await new Promise(setImmediate);
  assert.equal(vm.runInContext('state.projects.length',renderer),0);
  assert.equal(elements.app.classList.contains('account-onboarding'),true);
});

test('Settings vertical tabs keep one pane visible and support arrows, Home, End and activation', () => {
  const keys = ['general', 'packaging', 'integrations', 'privacy', 'account', 'billing'];
  const panels = Object.fromEntries(keys.map(key => ['settings-panel-' + key, createElementStub('section')]));
  const tabs = keys.map(key => {
    const tab = createElementStub('button');
    tab.setAttribute('aria-controls', 'settings-panel-' + key);
    return tab;
  });
  const document = createDocumentStub(panels, { tabs });
  const originalQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => selector === '[data-settings-tab]' ? tabs : originalQuery(selector);
  const renderer = loadRendererHelpers(document);
  renderer.initializeSettingsNavigation();
  const selected = index => {
    for (let i = 0; i < keys.length; i++) {
      assert.equal(tabs[i].getAttribute('aria-selected'), String(i === index));
      assert.equal(tabs[i].tabIndex, i === index ? 0 : -1);
      assert.equal(panels['settings-panel-' + keys[i]].hidden, i !== index);
    }
  };
  tabs[4].click(); selected(4);
  const press = (index, key) => {
    let prevented = false;
    tabs[index].dispatchEvent({ type: 'keydown', key, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  };
  press(4, 'ArrowDown'); selected(5); assert.equal(document.activeElement, tabs[5]);
  press(5, 'ArrowDown'); selected(0);
  press(0, 'ArrowUp'); selected(5);
  press(5, 'Home'); selected(0);
  press(0, 'End'); selected(5);
  tabs[2].click(); selected(2);
});

// Deferred startup and welcome focus regressions from independent review.
const signed = revision => ({revision, state:'signed_in', canUseWorkspace:true, identity:{id:'synthetic-a',email:'review@example.test'},message:''});
const out = revision => ({revision,state:'signed_out',canUseWorkspace:false,identity:null,message:''});
function fixture(defer) {
 const {document,elements} = createInteractiveRendererDom();
 let changed, reads=0, resolve;
 const pending = new Promise(r => {resolve=r;});
 const renderer = loadRendererHelpers(document,{crate:{
  getAccount:async()=>signed(1),onAccountChanged:callback=>{changed=callback;},
  getProjects:()=>{reads++;return defer&&reads===1?pending:Promise.resolve([{id:'fresh-project',files:[]}]);},
  getSettings:async()=>({}),getUsage:async()=>({}),getFigmaStatus:async()=>({connected:false}),
  onFilesUpdated:()=>{},onProjectUpdated:()=>{},onPendingFilesUpdated:()=>{},onPackageTrigger:()=>{},onFigmaAuthError:()=>{},onFigmaScanStarted:()=>{},onFigmaScanComplete:()=>{},onFigmaScanError:()=>{},
 }});
 return {document,elements,renderer,resolve,changed:s=>changed(s),reads:()=>reads};
}
test('control: initial signed-in startup reads and renders existing local projects',async()=>{
 const f=fixture(false);await f.document.listeners.DOMContentLoaded();
 assert.equal(f.reads(),1);assert.equal(vm.runInContext('state.projects[0].id',f.renderer),'fresh-project');
});
test('repro: sign-out/sign-in during initial workspace load loses replacement load',async()=>{
 const f=fixture(true);const initializing=f.document.listeners.DOMContentLoaded();
 await new Promise(setImmediate);assert.equal(f.reads(),1);
 f.changed(out(2));f.changed(signed(3));
 f.resolve([{id:'stale-project',files:[]}]);await initializing;await new Promise(setImmediate);
 const actual={reads:f.reads(),projectCount:vm.runInContext('state.projects.length',f.renderer),startupComplete:vm.runInContext('accountStartupLoaded',f.renderer),welcomeHidden:f.elements.app.classList.contains('account-onboarding')===false};
 console.log('STARTUP_RACE_RECEIPT',JSON.stringify(actual));
 assert.equal(actual.reads,2,'current authorized session must schedule a replacement workspace load');
 assert.equal(actual.projectCount,1);
});
test('control: sign-out/sign-in after completed startup reloads local projects',async()=>{
 const f=fixture(false);await f.document.listeners.DOMContentLoaded();
 f.changed(out(2));f.changed(signed(3));await new Promise(setImmediate);
 assert.equal(f.reads(),2);assert.equal(vm.runInContext('state.projects.length',f.renderer),1);
});
test('repro: waiting transition must move focus from hidden Sign in to visible Reopen',()=>{
 const {document,elements}=createInteractiveRendererDom();
 const renderer=loadRendererHelpers(document);
 const welcome=document.querySelector('#account-welcome');
 for(const id of ['welcome-signin','welcome-reopen','welcome-cancel','welcome-retry','welcome-signout']) welcome.appendChild(document.querySelector('#'+id));
 vm.runInContext("accountStatus={revision:1,state:'signed_out',canUseWorkspace:false,identity:null,message:''};renderAccount();",renderer);
 document.querySelector('#welcome-signin').focus();
 vm.runInContext("accountStatus={revision:2,state:'waiting',canUseWorkspace:false,identity:null,message:''};renderAccount();",renderer);
 const signin=document.querySelector('#welcome-signin'),reopen=document.querySelector('#welcome-reopen');
 console.log('WAITING_FOCUS_RECEIPT',JSON.stringify({signinHidden:signin.classList.contains('hidden'),reopenHidden:reopen.classList.contains('hidden'),activeIsSignin:document.activeElement===signin,activeIsReopen:document.activeElement===reopen}));
 assert.equal(document.activeElement===reopen,true,'pending welcome must focus its visible Reopen action');
});
test('repro: verifying transition must move focus from hidden Reopen to visible Cancel',()=>{
 const {document}=createInteractiveRendererDom();
 const renderer=loadRendererHelpers(document);
 const welcome=document.querySelector('#account-welcome');
 for(const id of ['welcome-signin','welcome-reopen','welcome-cancel','welcome-retry','welcome-signout']) welcome.appendChild(document.querySelector('#'+id));
 vm.runInContext("accountStatus={revision:1,state:'waiting',canUseWorkspace:false,identity:null,message:''};renderAccount();",renderer);
 document.querySelector('#welcome-reopen').focus();
 vm.runInContext("accountStatus={revision:2,state:'verifying',canUseWorkspace:false,identity:null,message:''};renderAccount();",renderer);
 const reopen=document.querySelector('#welcome-reopen'),cancel=document.querySelector('#welcome-cancel');
 console.log('VERIFYING_FOCUS_RECEIPT',JSON.stringify({reopenHidden:reopen.classList.contains('hidden'),cancelHidden:cancel.classList.contains('hidden'),activeIsReopen:document.activeElement===reopen,activeIsCancel:document.activeElement===cancel}));
 assert.equal(document.activeElement===cancel,true,'verification welcome must focus its visible Cancel action');
});

test('startup sign-out without reentry stays locked and never reloads stale local data',async()=>{
 const f=fixture(true);const initializing=f.document.listeners.DOMContentLoaded();await new Promise(setImmediate);
 f.changed(out(2));f.resolve([{id:'stale-project',files:[]}]);await initializing;
 assert.equal(f.reads(),1);assert.equal(vm.runInContext('state.projects.length',f.renderer),0);assert.equal(f.elements.app.classList.contains('account-onboarding'),true);
});
test('repeated startup account transitions load the latest allowed epoch once',async()=>{
 const f=fixture(true);const initializing=f.document.listeners.DOMContentLoaded();await new Promise(setImmediate);
 f.changed(out(2));f.changed(signed(3));f.changed(out(4));f.changed(signed(5));f.changed(signed(6));
 f.resolve([{id:'stale-project',files:[]}]);await initializing;
 assert.equal(f.reads(),2);assert.equal(vm.runInContext('state.projects[0].id',f.renderer),'fresh-project');
});
test('welcome cancel/error retargets hidden focus and repeated states preserve usable focus',()=>{
 const {document}=createInteractiveRendererDom();const renderer=loadRendererHelpers(document);const welcome=document.querySelector('#account-welcome');
 for(const id of ['welcome-signin','welcome-reopen','welcome-cancel','welcome-retry','welcome-signout']) welcome.appendChild(document.querySelector('#'+id));
 const status=state=>vm.runInContext(`accountStatus={revision:1,state:'${state}',canUseWorkspace:false,identity:null,message:''};renderAccount();`,renderer);
 status('waiting');document.querySelector('#welcome-cancel').focus();status('waiting');assert.equal(document.activeElement,document.querySelector('#welcome-cancel'));
 status('signed_out');assert.equal(document.activeElement,document.querySelector('#welcome-signin'));
 status('verifying');status('error');assert.equal(document.activeElement,document.querySelector('#welcome-signin'));
});
test('successful welcome return rejects a hidden Settings opener and returns to Projects',()=>{
 const {document}=createInteractiveRendererDom();const renderer=loadRendererHelpers(document);const welcome=document.querySelector('#account-welcome');
 welcome.appendChild(document.querySelector('#welcome-signin'));
 const projects=document.querySelector('.app-tab[data-tab="projects"]');
 vm.runInContext("accountWelcomeOpener=document.querySelector('#account-signin');accountStatus={state:'signed_out',canUseWorkspace:false,identity:null};renderAccount();",renderer);
 document.querySelector('#welcome-signin').focus();
 vm.runInContext("accountStatus={state:'signed_in',canUseWorkspace:true,identity:{id:'A',email:'a@example.test'}};renderAccount();",renderer);
 assert.equal(document.activeElement,projects);
});

function accountModalFixture(crate = {}) {
  const { document, elements } = createInteractiveRendererDom();
  const project = { id: 'account-modal-project', files: [{ name: 'Asset.png', path: '/synthetic/Asset.png', assetOrigin: 'existing', projectRole: 'asset' }], pendingFiles: [], excludedAssetKeys: [], assetBaseline: { status: 'decision-required', decision: null } };
  const renderer = loadRendererHelpers(document, { crate });
  renderer.testProject = project;
  vm.runInContext("state.projects=[testProject];state.selectedProjectId=testProject.id;accountStatus={revision:1,state:'signed_in',canUseWorkspace:true,identity:{id:'A'}};", renderer);
  const transition = () => vm.runInContext("acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}});acceptAccountSnapshot({revision:3,state:'signed_in',canUseWorkspace:true,identity:{id:'A'}});", renderer);
  return { document, elements, project, renderer, transition };
}

test('account expiry retires Existing Assets choices before same-account sign-in', async () => {
  const decisions = [];
  const f = accountModalFixture({ setExistingAssetsDecision: async (...args) => { decisions.push(args); return { success: true }; } });
  await f.renderer.showExistingAssetsDecisionModal(f.project);
  assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), false);
  f.transition();
  assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(await f.renderer.submitExistingAssetsDecision('skip'), false);
  assert.deepEqual(decisions, []);
  assert.equal(vm.runInContext('state.projects[0].id', f.renderer), f.project.id);
});

test('deferred Existing Assets preparation cannot reopen after account expiry and reentry', async () => {
  const held = createDeferred();
  const f = accountModalFixture({ getAssetWorkspace: () => held.promise });
  const opening = f.renderer.showExistingAssetsDecisionModal(f.project);
  await new Promise(setImmediate);
  f.transition();
  held.resolve({ projectId: f.project.id, files: f.project.files, pendingFiles: [] });
  assert.equal(await opening, false);
  assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
  assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), null);
});

test('allowed account refresh preserves modal inert and aria-hidden background', async () => {
  const f = accountModalFixture();
  await f.renderer.showExistingAssetsDecisionModal(f.project);
  vm.runInContext("acceptAccountSnapshot({revision:2,state:'signed_in',canUseWorkspace:true,identity:{id:'A'}})", f.renderer);
  for (const id of ['app-main', 'app-sidebar']) {
    assert.equal(f.elements[id].inert, true);
    assert.equal(f.elements[id].getAttribute('aria-hidden'), 'true');
  }
  assert.equal(f.elements['modal-existing-assets'].inert, false);
});

test('deferred project reads and watcher refresh cannot overwrite workspace after account transition', async () => {
  const held = createDeferred();
  const f = accountModalFixture({ getProjects: () => held.promise });
  const read = vm.runInContext('(async()=>{state.projects=await getAccountCurrentProjects()})()', f.renderer);
  const rejected = assert.rejects(read, /account_workspace_changed/);
  const refresh = f.renderer.refreshProjectState(f.project.id);
  f.transition();
  held.resolve([{ id: 'stale-read', files: [] }]);
  await rejected; await refresh;
  assert.equal(vm.runInContext('state.projects[0].id', f.renderer), f.project.id);
});

for (const decision of ['include', 'skip']) for (const rejected of [false, true]) for (const identity of ['A', 'B']) {
  test(`pending asset batch retires after account transition (decision=${decision}, reject=${rejected}, identity=${identity})`, async () => {
    let resolve, reject;
    const held = new Promise((yes, no) => { resolve = yes; reject = no; });
    const calls = [];
    const completed = decision === 'include' ? { pendingFiles: [] } : [];
    const method = decision === 'include' ? 'acceptPending' : 'rejectPending';
    const f = accountModalFixture({ [method]: async (_projectId, target) => {
      calls.push(target);
      return calls.length === 1 ? held : completed;
    } });
    attachOliviaReviewDescriptions(f);
    await f.renderer.ensureProjectAssetWorkspace(f.project);
    const batch = f.renderer.submitPendingAssetsBatchDecision(decision, f.project, [{ target: 'first' }, { target: 'second' }]);
    assert.deepEqual(calls, ['first']);
    vm.runInContext(`acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}});acceptAccountSnapshot({revision:3,state:'signed_in',canUseWorkspace:true,identity:{id:'${identity}'}});`, f.renderer);
    if (rejected) reject(new Error('Sign in to Crate to use your workspace.'));
    else resolve(completed);
    assert.equal(await batch, false);
    assert.deepEqual(calls, ['first']);
    assert.equal(vm.runInContext('state.projects[0].id', f.renderer), f.project.id);
    assertOliviaBulkReason(f, /Current asset review is unavailable/);
    assertC1Busy(f, false);
    await f.renderer.renderFiles();
    assertOliviaBulkReason(f, /already included/, [true, false]);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'All Existing Included');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    for (const id of ['btn-include-all-existing', 'btn-skip-all-existing']) {
      assert.equal(f.elements[id].getAttribute('aria-busy'), 'false');
      assert.equal(f.elements[id].classList.contains('is-action-busy'), false);
    }
    assert.deepEqual(cloneTestValue(vm.runInContext('state.projects', f.renderer)), [f.project]);
  });
}

function accountCreationFixture(overrides = {}) {
  const f = accountModalFixture({
    getProjects: async () => [{ id: 'account-modal-project', files: [] }],
    getSettings: async () => ({}), getUsage: async () => ({}),
    getFigmaStatus: async () => ({ connected: false }), ...overrides,
  });
  f.renderer.setupEventListeners();
  f.elements['input-project-name'].value = 'Synthetic new project';
  return f;
}
for (const outcome of ['authorization-rejection', 'authorization-rejection-persisted', 'success']) {
  test(`settled project creation after account transition reconciles without old selection (${outcome})`, async () => {
    const held = createDeferred(), read = createDeferred();
    const f = accountCreationFixture({ createProject: () => held.promise, getProjects: () => read.promise });
    const creating = f.renderer.createProject(); f.transition();
    if (outcome.startsWith('authorization-rejection')) held.reject(new Error('Sign in to Crate to use your workspace.'));
    else held.resolve({ id: 'created-old-account', files: [] });
    await new Promise(setImmediate);
    assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'reconciling');
    assert.equal(f.elements['btn-create-project'].disabled, true);
    read.resolve([{ id: 'account-modal-project', files: [] }, ...(outcome !== 'authorization-rejection' ? [{ id: 'created-old-account', files: [] }] : [])]);
    await creating;
    assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'idle');
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'account-modal-project');
    assert.equal(vm.runInContext('state.projects.length', f.renderer), outcome !== 'authorization-rejection' ? 2 : 1);
    assert.doesNotMatch(f.elements['project-creation-status'].textContent, /Restart/);
  });
}
test('account transition during creation refresh cannot merge or select the stale result', async () => {
  const held = createDeferred();let reads = 0;
  const f = accountCreationFixture({ createProject: async () => ({ id: 'old-created', files: [] }), getProjects: () => ++reads === 1 ? held.promise : Promise.resolve([{ id: 'new-selection', files: [] }]) });
  const creating = f.renderer.createProject();await new Promise(setImmediate);f.transition();
  vm.runInContext("state.projects=[{id:'new-selection',files:[]}];state.selectedProjectId='new-selection';", f.renderer);
  held.resolve([{ id: 'old-created', files: [] }]);await creating;
  assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'new-selection');
  assert.equal(vm.runInContext('state.projects.map(p=>p.id).join()', f.renderer), 'new-selection');
  assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'idle');
});
test('settled account rejection while signed out stays locked until current account projects reconcile', async () => {
  const held=createDeferred(),read=createDeferred();
  const f=accountCreationFixture({createProject:()=>held.promise,getProjects:()=>read.promise});
  const creating=f.renderer.createProject();
  vm.runInContext("accountStartupLoaded=true;acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}});",f.renderer);
  held.reject(new Error('Sign in to Crate to use your workspace.'));await creating;
  assert.equal(vm.runInContext('projectCreationPhase',f.renderer),'reconciling');
  vm.runInContext("acceptAccountSnapshot({revision:3,state:'signed_in',canUseWorkspace:true,identity:{id:'B'}});",f.renderer);
  read.resolve([{id:'account-modal-project',files:[]}]);await new Promise(setImmediate);
  assert.equal(vm.runInContext('projectCreationPhase',f.renderer),'idle');
});
test('unclassified creation rejection after account transition remains unresolved', async () => {
  const held=createDeferred();const f=accountCreationFixture({createProject:()=>held.promise});
  const creating=f.renderer.createProject();f.transition();held.reject(new Error('IPC transport disappeared'));await creating;
  assert.equal(vm.runInContext('projectCreationPhase',f.renderer),'unresolved');
});

test('workspace read begun before retired creation settles cannot unlock reconciliation', async () => {
  const created=createDeferred(),oldRead=createDeferred(),currentRead=createDeferred();let reads=0;
  const f=accountCreationFixture({createProject:()=>created.promise,getProjects:()=>++reads===1?oldRead.promise:currentRead.promise});
  const creating=f.renderer.createProject();vm.runInContext('accountStartupLoaded=true',f.renderer);f.transition();
  created.resolve({id:'saved-project',files:[]});await new Promise(setImmediate);
  oldRead.resolve([{id:'stale-list',files:[]}]);await new Promise(setImmediate);
  assert.equal(vm.runInContext('projectCreationPhase',f.renderer),'reconciling');
  assert.equal(vm.runInContext('state.projects[0].id',f.renderer),'account-modal-project');
  currentRead.resolve([{id:'account-modal-project',files:[]},{id:'saved-project',files:[]}]);await creating;
  assert.equal(vm.runInContext('projectCreationPhase',f.renderer),'idle');
  assert.equal(vm.runInContext('state.projects.length',f.renderer),2);
});

for (const identity of ['A', 'B']) {
  test(`clock expiry before account notification reconciles creation after sign-in (${identity})`, async t => {
    const { AccountSession } = require('../account-session');
    let now = 1000;
    const session = new AccountSession({ config: {}, now: () => now });
    t.after(() => session.shutdown());
    session.record = { identity: { id: 'A' } };
    session.accessToken = 'synthetic-access';
    session.authorizeUntil(now + 60_000);
    session.publish('signed_in', '', { id: 'A' });
    // Use main's production authorization closure, including its direct clock
    // check, without launching Electron or touching credentials.
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const authorizationSource = mainSource.slice(mainSource.indexOf('function captureAccountAuthorization()'),
      mainSource.indexOf('function registerTrustedIpcHandler'));
    const authorize = vm.runInNewContext(`${authorizationSource}; captureAccountAuthorization()`, { accountSession: session });
    let createCalls = 0, mutations = 0, reads = 0;
    const currentRead = createDeferred();
    const f = accountCreationFixture({
      createProject: async () => {
        createCalls++;
        authorize();
        mutations++;
        return { id: 'unexpected-project', files: [] };
      },
      getProjects: () => {
        reads++;
        if (!session.canUseWorkspace()) return Promise.reject(new Error('Sign in to Crate to use your workspace.'));
        return currentRead.promise;
      },
    });
    vm.runInContext('accountStartupLoaded=true', f.renderer);
    const epoch = vm.runInContext('accountWorkspaceEpoch', f.renderer);
    session.on('change', snapshot => {
      f.renderer.nextSnapshot = snapshot;
      vm.runInContext('acceptAccountSnapshot(nextSnapshot)', f.renderer);
    });
    // Advance the actual session clock without firing its notification timer.
    now = session.accessExpiresAt;
    assert.equal(session.canUseWorkspace(), false);
    assert.equal(vm.runInContext('accountStatus.canUseWorkspace', f.renderer), true);
    await f.renderer.createProject();
    assert.equal(vm.runInContext('accountWorkspaceEpoch', f.renderer), epoch);
    assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'reconciling');
    assert.equal(reads, 1, 'the known settled rejection attempts an authoritative read immediately');
    assert.equal(f.elements['btn-create-project'].disabled, true);
    await f.renderer.createProject();
    assert.equal(createCalls, 1, 'denied reconciliation must not permit duplicate creation');
    assert.equal(mutations, 0);

    session.publish('expired');
    session.record = { identity: { id: identity } };
    session.accessToken = 'synthetic-reauthenticated-access';
    session.authorizeUntil(now + 60_000);
    session.publish('signed_in', '', { id: identity });
    assert.equal(reads, 2);
    assert.equal(f.elements['btn-create-project'].disabled, true);
    await f.renderer.createProject();
    assert.equal(createCalls, 1, 'sign-in alone must not unlock creation before the list settles');
    currentRead.resolve([{ id: 'account-modal-project', files: [] }, { id: 'already-saved', files: [] }]);
    await new Promise(setImmediate);
    assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'idle');
    assert.equal(f.elements['btn-create-project'].disabled, false);
    assert.equal(vm.runInContext('state.projects.map(p=>p.id).join()', f.renderer), 'account-modal-project,already-saved');
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'account-modal-project');
    assert.equal(createCalls, 1);
    assert.equal(mutations, 0);
    assert.doesNotMatch(f.elements['project-creation-status'].textContent, /Restart/);
  });
}

test('ambiguous creation rejection stays unresolved after reauthentication and an authoritative list', async () => {
  let createCalls = 0, reads = 0;
  const f = accountCreationFixture({
    createProject: async () => { createCalls++; throw new Error('IPC transport disappeared'); },
    getProjects: async () => { reads++; return [{ id: 'account-modal-project', files: [] }]; },
  });
  vm.runInContext('accountStartupLoaded=true', f.renderer);
  await f.renderer.createProject();
  assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'unresolved');
  assert.equal(reads, 0);
  f.transition();
  await new Promise(setImmediate);
  assert.equal(reads, 1);
  assert.equal(vm.runInContext('projectCreationPhase', f.renderer), 'unresolved');
  assert.equal(f.elements['btn-create-project'].disabled, true);
  await f.renderer.createProject();
  assert.equal(createCalls, 1);
});

// Settled creation recovery matrix: real session clock + production main IPC
// authorization wrapper; only provider, persistence and IPC delivery are synthetic.
function settledRecoveryFixture(t) {
  const { AccountSession } = require('../account-session');
  const identity = suffix => ({ id: `11111111-1111-4111-8111-11111111111${suffix}`, email: 'synthetic@example.test', verified: true, methods: ['email'] });
  let now = 1000, creates = 0, mutations = 0;
  const refreshGate = createDeferred(), createGate = createDeferred(), reads = [], timers = [], snapshots = [];
  const session = new AccountSession({ config: {}, now: () => now,
    provider: { refresh: () => refreshGate.promise, validate: async () => ({ subject: identity(1).id, expiresAt: now + 60000 }), me: async () => identity(1), revoke: async () => {} },
    credentials: { write() {}, clear() {} } });
  t.after(() => session.shutdown());
  const allow = (id = 1) => { session.record = { identity: identity(id), refreshToken: 'synthetic-refresh' }; session.accessToken = 'synthetic-access'; session.authorizeUntil(now + 60000); session.publish('signed_in', '', identity(id)); };
  allow();
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handlers = {};
  const main = vm.createContext({ accountSession: session, ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, assertTrustedRendererIpc() {} });
  vm.runInContext(source.slice(source.indexOf('function captureAccountAuthorization()'), source.indexOf('function initializeAccountSession()')), main);
  main.create = () => createGate.promise;
  vm.runInContext("registerTrustedIpcHandler('projects:create', () => create())", main);
  const { document, elements } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {
    createProject: () => { creates++; return handlers['projects:create']({}); },
    getProjects: () => { const read = createDeferred(); read.authorized = session.canUseWorkspace(); reads.push(read); return read.promise; },
    getSettings: async () => ({}), getUsage: async () => ({}), getFigmaStatus: async () => ({ connected: false }),
  } }, { setTimeout: (callback, delay) => { const timer = { callback, delay, cleared: false }; timers.push(timer); return timer; }, clearTimeout: timer => { if (timer) timer.cleared = true; } });
  const evaluate = code => vm.runInContext(code, renderer);
  renderer.initial = session.snapshot();
  evaluate("state.projects=[{id:'selected',files:[]}];state.selectedProjectId='selected';accountStatus=initial;accountStartupLoaded=true;");
  renderer.setupEventListeners(); elements['input-project-name'].value = 'Synthetic project';
  session.on('change', snapshot => { snapshots.push(snapshot); renderer.incoming = snapshot; evaluate('acceptAccountSnapshot(incoming)'); });
  const list = (count = 2) => Array.from({ length: count }, (_, i) => ({ id: i === 0 ? 'selected' : `saved-${i}`, files: [] }));
  const expire = (notify = false) => { now = session.accessExpiresAt; if (notify) session.publish('expired'); };
  const rejectRead = index => reads[index].reject(new Error('Sign in to Crate to use your workspace.'));
  const assertLocked = phase => { assert.equal(evaluate('projectCreationPhase'), phase); assert.equal(elements['btn-create-project'].disabled, true); assert.equal(creates, 1); assert.equal(evaluate('state.selectedProjectId'), 'selected'); };
  const assertRecovered = (count = 2) => {
    assert.equal(evaluate('projectCreationPhase'), 'idle');
    assert.deepEqual(JSON.parse(evaluate('JSON.stringify(state.projects)')), list(count));
    assert.equal(evaluate('state.selectedProjectId'), 'selected');
    assert.equal(elements['btn-create-project'].disabled, count >= evaluate('MAX_PROJECTS'));
    assert.equal(evaluate('projectCreationRecoveryRead'), null);
    assert.equal(creates, 1);
  };
  return { renderer, document, elements, evaluate, session, reads, timers, snapshots, allow, expire, list, rejectRead, assertLocked, assertRecovered, creates: () => creates, mutations: () => mutations,
    start: () => renderer.createProject(),
    settle: value => createGate.resolve(value), reject: error => createGate.reject(error),
    persist: () => { mutations++; createGate.resolve({ id: 'saved-1', files: [] }); },
    renew: async () => { refreshGate.resolve({ access_token: 'new-synthetic', refresh_token: 'new-synthetic-refresh' }); await session.refreshing; },
    fire: delay => { const timer = timers.find(item => !item.cleared && item.delay === delay); assert.ok(timer, `active ${delay}ms deadline`); timer.callback(); },
  };
}
const recoveryTurn = () => new Promise(setImmediate);
const RECOVERY_UNCONFIRMED_STATUS = 'Crate couldn’t confirm whether this project was saved. Crate will check your saved projects so you can see if it’s there.';

async function unconfirmedRecovery(t) {
  // Production path: main rejects the settled create for a sign-in, and the
  // automatic saved-project read then fails, leaving the recovery button.
  const f = settledRecoveryFixture(t); const creating = f.start(); f.reject(new Error('Sign in to Crate to use your workspace.'));
  await recoveryTurn(); f.reads[0].reject(new Error('read failed')); await recoveryTurn();
  const retry = f.elements['new-project-form'].children.find(child => child.id === 'btn-retry-project-recovery');
  return { f, creating, retry, status: f.elements['project-creation-status'],
    projectsTab: f.document.querySelector('.app-tab[data-tab="projects"]'),
    otherTab: f.document.querySelector('.app-tab[data-tab="current-project"]') };
}

test('2A recovery: unconfirmed result keeps creation locked and offers only a saved-project check', async t => {
  const { f, retry, status } = await unconfirmedRecovery(t);
  f.assertLocked('reconciling');
  for (const id of ['btn-cancel-project', 'input-project-name']) assert.equal(f.elements[id].disabled, true, id);
  assert.equal(f.elements['btn-create-project'].textContent, '▶ Start Watching');
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'false');
  assert.equal(retry.type, 'button'); assert.equal(retry.className, 'app-btn');
  assert.equal(retry.textContent, 'Check saved projects'); assert.equal(retry.disabled, false);
  assert.equal(retry.getAttribute('aria-describedby'), 'project-creation-status');
  assert.equal(retry.getAttribute('aria-busy'), 'false');
  assert.equal(status.textContent, RECOVERY_UNCONFIRMED_STATUS);
  assert.equal(status.getAttribute('role'), 'status'); assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.classList.contains('is-recovery-status'), true);
  assert.equal(f.reads.length, 1); assert.equal(f.creates(), 1);
  assert.equal(f.document.activeElement, f.document.body, 'automatic recovery does not move focus');
});

for (const outcome of ['found', 'not-found']) test(`2A recovery: ${outcome} check unlocks to saved projects without repeating createProject`, async t => {
  const { f, creating, retry, status, projectsTab } = await unconfirmedRecovery(t);
  retry.focus(); retry.click(); await recoveryTurn();
  assert.equal(f.reads.length, 2); f.assertLocked('reconciling');
  assert.equal(retry.disabled, true); assert.equal(retry.textContent, 'Checking…'); assert.equal(retry.getAttribute('aria-busy'), 'true');
  assert.equal(status.textContent, 'Checking your saved projects…');
  assert.equal(status.classList.contains('is-recovery-status'), true);
  const projects = outcome === 'found' ? f.list() : [{ id: 'selected', files: [] }];
  f.reads[1].resolve(projects); await creating; await recoveryTurn();
  assert.equal(f.evaluate('projectCreationPhase'), 'idle');
  assert.equal(f.creates(), 1, 'recovery never repeats createProject'); assert.equal(f.reads.length, 2);
  assert.deepEqual(JSON.parse(f.evaluate('JSON.stringify(state.projects)')), projects);
  assert.equal(status.textContent, 'Review your saved projects before starting another.');
  assert.equal(status.classList.contains('is-recovery-status'), false);
  assert.equal(retry.classList.contains('hidden'), true);
  assert.equal(f.elements['new-project-form'].classList.contains('hidden'), true, 'the saved projects list is shown');
  assert.equal(f.elements['btn-create-project'].disabled, false);
  assert.equal(f.elements['btn-create-project'].textContent, '▶ Start Watching');
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'false');
  assert.equal(f.document.activeElement, projectsTab, 'focus moves to Projects instead of the hidden form');
});

for (const failure of ['error', 'deadline']) test(`2A recovery: ${failure} on a user check returns focus to Check saved projects`, async t => {
  const { f, retry, status } = await unconfirmedRecovery(t);
  retry.focus(); retry.click(); await recoveryTurn();
  // Chromium moves focus off a button once it becomes disabled.
  f.document.activeElement = f.document.body;
  if (failure === 'error') f.reads[1].reject(new Error('read failed')); else f.fire(10000);
  await recoveryTurn();
  f.assertLocked('reconciling'); assert.equal(f.creates(), 1);
  assert.equal(retry.disabled, false); assert.equal(retry.textContent, 'Check saved projects');
  assert.equal(retry.getAttribute('aria-busy'), 'false');
  assert.equal(status.textContent, RECOVERY_UNCONFIRMED_STATUS);
  assert.equal(f.document.activeElement, retry);
});

test('2A recovery: settling never takes focus the user moved elsewhere', async t => {
  const failed = await unconfirmedRecovery(t);
  failed.retry.click(); await recoveryTurn();
  failed.otherTab.focus(); failed.f.reads[1].reject(new Error('read failed')); await recoveryTurn();
  assert.equal(failed.f.document.activeElement, failed.otherTab);
  failed.retry.click(); await recoveryTurn();
  failed.otherTab.focus(); failed.f.reads[2].resolve(failed.f.list()); await recoveryTurn();
  assert.equal(failed.f.evaluate('projectCreationPhase'), 'idle');
  assert.equal(failed.f.document.activeElement, failed.otherTab);
});

test('2A recovery spacing and busy state stay off ordinary project-creation messages', async t => {
  const f = settledRecoveryFixture(t); const creating = f.start();
  const status = f.elements['project-creation-status'];
  assert.equal(status.textContent, 'Starting project. Please wait.');
  assert.equal(status.classList.contains('is-recovery-status'), false);
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'true', 'creating is the busy create state');
  f.reject(new Error('transport disappeared')); await creating;
  f.assertLocked('unresolved'); assert.match(status.textContent, /Restart Crate before trying again/);
  assert.equal(status.classList.contains('is-recovery-status'), false);
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'false');
});

for (const id of [1, 2]) test(`recovery matrix 01: pending create remains exclusive across identity ${id}`, async t => {
  const f = settledRecoveryFixture(t); const creating = f.start();
  f.expire(true); f.allow(id); f.reads[0].resolve(f.list()); await recoveryTurn();
  f.assertLocked('creating'); await f.start(); assert.equal(f.creates(), 1);
  f.settle({ error: 'max_projects_reached' }); await recoveryTurn();
  f.assertLocked('reconciling'); f.reads[1].resolve(f.list()); await creating; f.assertRecovered();
});

test('recovery matrix 02,04,11,12: same identity refresh demand survives pending denied read and coalesces', async t => {
  const f = settledRecoveryFixture(t); const refreshing = f.session.refresh();
  f.expire(); const creating = f.start(); await recoveryTurn(); f.assertLocked('reconciling');
  assert.equal(f.reads.length, 1); assert.equal(f.reads[0].authorized, false);
  await f.renew(); await refreshing;
  for (let i = 0; i < 5; i++) f.session.publish('signed_in');
  assert.equal(f.reads.length, 1, 'authorized demand coalesces behind denied pending read');
  f.rejectRead(0); await recoveryTurn();
  assert.equal(f.reads.length, 2, 'failed owner must honor newer authorization demand');
  assert.equal(f.reads[1].authorized, true); f.assertLocked('reconciling');
  const owner = f.evaluate('projectCreationRecoveryRead'); assert.ok(owner);
  for (let i = 0; i < 5; i++) f.session.publish('signed_in');
  assert.equal(f.evaluate('projectCreationRecoveryRead'), owner); assert.equal(f.reads.length, 2);
  f.reads[1].resolve(f.list()); await creating; await recoveryTurn();
  f.assertRecovered(); assert.equal(f.reads.length, 2); assert.equal(f.mutations(), 0);
  assert.ok(f.snapshots.every(snapshot => snapshot.canUseWorkspace && snapshot.state === 'signed_in'));
});

test('recovery matrix 04: sole allowed snapshot after denied read has already settled recovers', async t => {
  const f = settledRecoveryFixture(t); const refreshing = f.session.refresh(); f.expire();
  const creating = f.start(); await recoveryTurn(); f.rejectRead(0); await creating;
  f.assertLocked('reconciling'); await f.renew(); await refreshing;
  assert.equal(f.reads.length, 2); f.assertLocked('reconciling');
  f.reads[1].resolve(f.list()); await recoveryTurn(); f.assertRecovered();
  assert.equal(f.snapshots.length, 1); assert.equal(f.snapshots[0].canUseWorkspace, true);
});

for (const timing of ['before-result', 'between-result-and-read', 'during-read']) {
  test(`recovery matrix 03,05: expiry ${timing} retires reads and recovers`, async t => {
    const f = settledRecoveryFixture(t); const creating = f.start();
    if (timing === 'before-result') f.expire(true);
    f.reject(new Error('Sign in to Crate to use your workspace.'));
    if (timing === 'between-result-and-read') f.expire(true);
    await recoveryTurn();
    if (timing === 'during-read') f.expire(true);
    f.assertLocked('reconciling'); const retired = [...f.reads];
    f.allow(); await recoveryTurn();
    assert.equal(f.reads.length, retired.length + 1);
    for (const read of retired) read.resolve([{ id: 'retired', files: [] }]);
    await recoveryTurn(); f.assertLocked('reconciling');
    assert.equal(f.evaluate('state.projects[0].id'), 'selected');
    f.reads.at(-1).resolve(f.list()); await creating; await recoveryTurn(); f.assertRecovered();
  });
}

for (const id of [1, 2]) test(`recovery matrix 06: logout then identity ${id} requires a current read`, async t => {
  const f = settledRecoveryFixture(t); f.expire(); const creating = f.start(); await recoveryTurn();
  f.rejectRead(0); await creating; await f.session.logout(); f.allow(id);
  f.assertLocked('reconciling'); assert.equal(f.reads.length, 2);
  await f.start(); assert.equal(f.creates(), 1);
  f.reads[1].resolve(f.list()); await recoveryTurn(); f.assertRecovered();
});

test('recovery matrix 07: production main post-persistence authorization rejection requires saved list', async t => {
  const f = settledRecoveryFixture(t); const creating = f.start(); f.expire(); f.persist();
  await recoveryTurn(); f.assertLocked('reconciling'); assert.equal(f.mutations(), 1);
  f.rejectRead(0); await creating; f.allow(); f.reads[1].resolve(f.list()); await recoveryTurn();
  f.assertRecovered(); assert.equal(f.mutations(), 1);
});

for (const outcome of ['success', 'known-error']) test(`recovery matrix 08: stale ${outcome} preserves selection and cap`, async t => {
  const f = settledRecoveryFixture(t); const creating = f.start();
  // Renderer observes expiry then a renewal while main's operation remains in
  // the same session generation, permitting the settled success/error through.
  f.expire(true); f.allow();
  f.settle(outcome === 'success' ? { id: 'old-created', files: [] } : { error: 'max_projects_reached' });
  await recoveryTurn(); f.assertLocked('reconciling');
  f.reads[0].resolve([{ id: 'stale-pre-settlement', files: [] }]); await recoveryTurn();
  f.assertLocked('reconciling'); const count = f.evaluate('MAX_PROJECTS');
  f.reads[1].resolve(f.list(count)); await creating; f.assertRecovered(count);
  assert.equal(f.evaluate("state.projects.some(p=>p.id==='old-created')"), false);
});

test('recovery matrix 09: transition during successful create follow-up read fences selection', async t => {
  const f = settledRecoveryFixture(t); const creating = f.start(); f.settle({ id: 'old-created', files: [] });
  await recoveryTurn(); f.expire(true); f.allow(2);
  f.reads[0].resolve([{ id: 'old-created', files: [] }]); await recoveryTurn();
  f.assertLocked('reconciling'); f.reads[1].resolve([{ id: 'pre-settlement', files: [] }]);
  await recoveryTurn(); f.assertLocked('reconciling');
  f.reads[2].resolve(f.list()); await creating; f.assertRecovered();
});

for (const settleOld of ['resolve', 'reject']) test(`recovery matrix 10,13,16: retired ${settleOld}/finally cannot block or clear new owner or attempt`, async t => {
  const f = settledRecoveryFixture(t); f.expire(); const creating = f.start(); await recoveryTurn();
  const old = f.reads[0]; f.allow(2); await recoveryTurn();
  assert.equal(f.reads.length, 2, 'never-settling retired request cannot block new identity');
  const owner = f.evaluate('projectCreationRecoveryRead'); assert.ok(owner);
  // Keep the old promise pending through recovery and start another create.
  f.reads[1].resolve(f.list()); await recoveryTurn(); f.assertRecovered();
  const pending = createDeferred(); f.renderer.window.crate.createProject = () => pending.promise;
  const second = f.start(); assert.equal(f.evaluate('projectCreationPhase'), 'creating');
  if (settleOld === 'resolve') old.resolve([{ id: 'retired', files: [] }]); else old.reject(new Error('late denied'));
  await creating; await recoveryTurn();
  assert.equal(f.evaluate('projectCreationPhase'), 'creating');
  assert.equal(f.evaluate('projectCreationRecoveryRead'), null);
  assert.equal(f.evaluate('state.projects.map(p=>p.id).join()'), 'selected,saved-1');
  pending.resolve({ error: 'max_projects_reached' }); await second;
});

for (const failure of ['error', 'deadline', 'invalid-list']) test(`recovery matrix 14: ${failure} exposes bounded saved-project retry without account events`, async t => {
  const f = settledRecoveryFixture(t); const creating = f.start(); f.reject(new Error('Sign in to Crate to use your workspace.'));
  await recoveryTurn();
  if (failure === 'error') f.reads[0].reject(new Error('read failed'));
  else if (failure === 'deadline') f.fire(10000);
  else f.reads[0].resolve(null);
  await recoveryTurn(); f.assertLocked('reconciling');
  const retry = f.elements['new-project-form'].children.find(child => child.id === 'btn-retry-project-recovery');
  assert.ok(retry); assert.equal(retry.disabled, false); assert.equal(retry.classList.contains('hidden'), false);
  assert.equal(retry.textContent, 'Check saved projects');
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'false');
  assert.equal(f.elements['project-creation-status'].textContent, RECOVERY_UNCONFIRMED_STATUS);
  retry.click(); retry.click(); await recoveryTurn();
  assert.equal(f.reads.length, 2, 'double retry coalesces'); f.assertLocked('reconciling');
  assert.equal(retry.textContent, 'Checking…'); assert.equal(retry.getAttribute('aria-busy'), 'true');
  assert.equal(f.elements['btn-create-project'].getAttribute('aria-busy'), 'false', 'Start Watching is disabled, not busy');
  f.reads[1].resolve(f.list()); await creating; await recoveryTurn(); f.assertRecovered();
  if (failure === 'deadline') { f.reads[0].resolve([{ id: 'late', files: [] }]); await recoveryTurn(); f.assertRecovered(); }
  assert.equal(f.snapshots.length, 0);
});

for (const outcome of ['transport', 'unknown-typed', 'deadline']) test(`recovery matrix 15: ${outcome} remains unresolved after account/list/late result`, async t => {
  const f = settledRecoveryFixture(t); const creating = f.start();
  if (outcome === 'transport') f.reject(new Error('transport disappeared'));
  else if (outcome === 'unknown-typed') f.settle({ error: 'unknown_persistence' });
  else f.fire(30000);
  await creating; f.assertLocked('unresolved'); f.expire(true); f.allow(2);
  f.reads[0].resolve(f.list()); if (outcome === 'deadline') f.persist();
  await recoveryTurn(); f.assertLocked('unresolved'); await f.start(); assert.equal(f.creates(), 1);
  const retry = f.elements['new-project-form'].children.find(child => child.id === 'btn-retry-project-recovery');
  assert.ok(!retry?.listeners.click?.length || retry.classList.contains('hidden'));
});

for (const outcome of ['resolve', 'reject']) test(`recovery matrix 13: retired ${outcome}/finally leaves replacement read owned and locked`, async t => {
  const f = settledRecoveryFixture(t); f.expire(); const creating = f.start(); await recoveryTurn();
  const retired = f.reads[0]; f.allow(2); const current = f.evaluate('projectCreationRecoveryRead');
  assert.ok(current); assert.equal(f.reads.length, 2);
  if (outcome === 'resolve') retired.resolve([{ id: 'retired', files: [] }]); else retired.reject(new Error('denied'));
  await creating; await recoveryTurn(); f.assertLocked('reconciling');
  assert.equal(f.evaluate('projectCreationRecoveryRead'), current);
  assert.equal(f.evaluate('state.projects[0].id'), 'selected');
  f.reads[1].resolve(f.list()); await recoveryTurn(); f.assertRecovered();
});

for (const outcome of ['resolve', 'reject']) test(`recovery matrix 09,10: never-settling success follow-up detaches; pre-settlement ${outcome} is fenced`, async t => {
  const f = settledRecoveryFixture(t); const creating = f.start(); f.settle({ id: 'old-created', files: [] });
  await recoveryTurn(); const retiredFollowUp = f.reads[0]; f.expire(true); f.allow(2);
  const preSettlement = f.reads[1]; await recoveryTurn();
  assert.equal(f.reads.length, 3, 'settled creation must recover without retired follow-up settling');
  f.assertLocked('reconciling'); const owner = f.evaluate('projectCreationRecoveryRead');
  if (outcome === 'resolve') preSettlement.resolve([{ id: 'old-list', files: [] }]); else preSettlement.reject(new Error('old-read-failed'));
  await recoveryTurn(); f.assertLocked('reconciling'); assert.equal(f.evaluate('projectCreationRecoveryRead'), owner);
  f.reads[2].resolve(f.list()); await creating; f.assertRecovered();
  retiredFollowUp.reject(new Error('late follow-up denial')); await recoveryTurn(); f.assertRecovered();
});

test('recovery matrix 11: replayed snapshot cannot generate an error retry loop', async t => {
  const f = settledRecoveryFixture(t); f.expire(); const creating = f.start(); await recoveryTurn();
  // Repeated delivery of the same revision is not a new authorization demand.
  f.renderer.replay = f.evaluate('accountStatus');
  assert.equal(f.renderer.replay.canUseWorkspace, true, 'replay the original allowed snapshot');
  for (let i = 0; i < 8; i++) f.evaluate('acceptAccountSnapshot(replay)');
  f.rejectRead(0); await creating; await recoveryTurn();
  assert.equal(f.reads.length, 1); f.assertLocked('reconciling');
  assert.equal(f.evaluate('projectCreationRecoveryRead'), null);
});


function existingNotificationFixture(getProjectsOverride) {
  const {document, elements} = createInteractiveRendererDom();
  const projects = ['a', 'b'].map(id => ({id, name: `Synthetic ${id}`, type:'branding', status:'watching',
    files:[{name:`${id}.png`,path:`/synthetic/${id}.png`,source:'figma-auto',assetOrigin:'existing',projectRole:'asset'}],
    pendingFiles:[],excludedAssetKeys:[],assetBaseline:{status:'decision-required',establishedAt:1,decision:null}}));
  let handler, decisions = 0, packages = 0;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, {crate:{
    getProjects: getProjectsOverride || (async () => projects),
    getSettings: async () => ({}), getUsage: async () => ({}), getFigmaStatus: async () => ({connected:false}),
    setExistingAssetsDecision: async () => {decisions++;}, preparePackageReview: async () => {packages++;},
    onExistingAssetsReview: callback => {handler=callback;},
    onFilesUpdated:noOp,onProjectUpdated:noOp,onPendingFilesUpdated:noOp,onPackageTrigger:noOp,
    onFigmaAuthError:noOp,onFigmaScanStarted:noOp,onFigmaScanComplete:noOp,onFigmaScanError:noOp,
  }});
  renderer.testProjects = projects;
  vm.runInContext("state.projects=testProjects;state.selectedProjectId='a';accountStatus={canUseWorkspace:true,identity:{id:'synthetic'}};",renderer);
  document.querySelector('#tab-current-project').classList.add('active');
  renderer.setupMainProcessListeners();
  return {document,elements,projects,renderer,click:(id='b',establishedAt=1)=>handler({projectId:id,establishedAt}),decisions:()=>decisions,packages:()=>packages};
}

test('Existing Assets notification opens the sole current same/cross-project dialog without deciding or packaging', async () => {
  for (const target of ['a','b']) {
    const f=existingNotificationFixture();
    await f.renderer.renderFiles();
    const previous=vm.runInContext('existingAssetsModalSessionId',f.renderer);
    await f.click(target);
    assert.equal(vm.runInContext('state.selectedProjectId',f.renderer),target);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'),false);
    assert.deepEqual(Array.from(f.renderer.getVisibleBlockingModalIds()),['modal-existing-assets']);
    assert.ok(vm.runInContext('existingAssetsModalSessionId',f.renderer)>previous);
    assert.equal(getElementTreeText(f.elements['existing-assets-modal-list']).includes(`${target}.png`),true);
    assert.equal(f.document.activeElement,f.elements['btn-include-existing-assets']);
    assert.equal(f.decisions(),0);assert.equal(f.packages(),0);
  }
});

test('Existing Assets notification preserves unrelated dialogs and in-flight decisions', async () => {
  for(const modal of ['modal-success','modal-package','modal-upgrade','modal-existing-assets']) {
    const f=existingNotificationFixture();
    if(modal==='modal-existing-assets') {
      await f.renderer.renderFiles();
      vm.runInContext('existingAssetsDecisionRequest={projectId:"a"};',f.renderer);
    } else { f.elements[modal].classList.remove('hidden'); f.renderer.claimModalLease(modal); }
    await f.click();
    assert.equal(vm.runInContext('state.selectedProjectId',f.renderer),'a',modal);
    assert.equal(f.elements[modal].classList.contains('hidden'),false,modal);
    assert.equal(f.decisions(),0);assert.equal(f.packages(),0);
  }
});

test('Existing Assets notification ignores resolved, missing, wrong-generation and stale selection/account reads', async () => {
  for(const boundary of ['resolved','missing','generation','selection','account']) {
    const pending=createDeferred();
    const f=existingNotificationFixture(()=>pending.promise);
    const clicking=f.click('b',boundary==='generation'?2:1);
    if(boundary==='resolved') f.projects[1].assetBaseline.status='included';
    if(boundary==='missing') f.projects.pop();
    if(boundary==='selection') f.renderer.setSelectedProject('a',{invalidate:true});
    if(boundary==='account') vm.runInContext('accountWorkspaceEpoch++;accountStatus.canUseWorkspace=false;',f.renderer);
    pending.resolve(f.projects);await clicking;
    assert.equal(vm.runInContext('state.selectedProjectId',f.renderer),'a',boundary);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'),true,boundary);
  }
});

test('Existing Assets Settings toggle renders absent as on and saves independent explicit false', async () => {
  const {document,elements}=createInteractiveRendererDom();const updates=[];
  const renderer=loadRendererHelpers(document,{crate:{updateSetting:async(key,value)=>{updates.push([key,value]);return {notifications:true,[key]:value};}}});
  vm.runInContext('state.settings={notifications:true};',renderer);
  renderer.renderSettingsControls();
  assert.equal(elements['toggle-existing-assets-notifications'].checked,true);
  renderer.setupEventListeners();
  elements['toggle-existing-assets-notifications'].checked=false;
  await elements['toggle-existing-assets-notifications'].listeners.change[0]();
  assert.deepEqual(updates,[['existingAssetsNotifications',false]]);
  renderer.renderSettingsControls();
  assert.equal(elements['toggle-existing-assets-notifications'].checked,false);
  assert.equal(elements['toggle-notifications'].checked,true);
});


test('Existing Assets notification preserves active Add Files work', async () => {
  const f=existingNotificationFixture();
  vm.runInContext('activeAddFilesOperation={projectId:"a",requestId:1};',f.renderer);
  await f.click();
  assert.equal(vm.runInContext('state.selectedProjectId',f.renderer),'a');
  assert.equal(vm.runInContext('activeAddFilesOperation.requestId',f.renderer),1);
});

test('a later Settings or Projects tab choice supersedes delayed Existing Assets notification navigation', async () => {
  for (const tab of ['settings', 'projects']) {
    const pending = createDeferred();
    const f = existingNotificationFixture(() => pending.promise);
    f.renderer.setupEventListeners();
    const clicking = f.click('b');
    const chosen = [...f.document.querySelectorAll('.app-tab')].find(element => element.dataset.tab === tab);
    chosen.click();
    chosen.focus();
    pending.resolve(f.projects);
    await clicking;
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'a', tab);
    assert.equal(f.elements[`tab-${tab}`].classList.contains('active'), true, tab);
    assert.equal(f.elements['tab-current-project'].classList.contains('active'), false, tab);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true, tab);
    assert.equal(f.document.activeElement, chosen, tab);
    assert.equal(f.decisions(), 0);
    assert.equal(f.packages(), 0);
  }
});

test('a later tab choice also cancels notification rendering while its asset workspace is loading', async () => {
  for (const tab of ['settings', 'projects']) {
    const pending = createDeferred();
    const f = existingNotificationFixture();
    const loadWorkspace = f.renderer.window.crate.getAssetWorkspace;
    f.renderer.window.crate.getAssetWorkspace = () => pending.promise;
    f.renderer.setupEventListeners();
    const clicking = f.click('b');
    await new Promise(setImmediate);
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'b');
    const chosen = [...f.document.querySelectorAll('.app-tab')].find(element => element.dataset.tab === tab);
    chosen.click();
    chosen.focus();
    pending.resolve(await loadWorkspace('b'));
    await clicking;
    assert.equal(f.elements[`tab-${tab}`].classList.contains('active'), true, tab);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true, tab);
    assert.equal(f.document.activeElement, chosen, tab);
    assert.equal(f.decisions(), 0);
    assert.equal(f.packages(), 0);
  }
});


test('latest Existing Assets notice click wins in either project-read completion order', async () => {
  for (const order of ['older-first', 'newer-first']) {
    const first = createDeferred(), second = createDeferred();
    let reads = 0;
    const f = existingNotificationFixture(() => (++reads === 1 ? first.promise : second.promise));
    const older = f.click('a');
    const newer = f.click('b');
    if (order === 'older-first') {
      first.resolve(f.projects); await older;
      assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
      second.resolve(f.projects); await newer;
    } else {
      second.resolve(f.projects); await newer;
      first.resolve(f.projects); await older;
    }
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'b', order);
    assert.equal(getElementTreeText(f.elements['existing-assets-modal-list']).includes('b.png'), true, order);
    assert.equal(f.document.activeElement, f.elements['btn-include-existing-assets'], order);
    assert.equal(f.decisions(), 0); assert.equal(f.packages(), 0);
  }
});

test('a newer notice also cancels the older notice asset-workspace render while its own read waits', async () => {
  const read = createDeferred(), workspace = createDeferred();
  let reads = 0;
  const f = existingNotificationFixture(() => (++reads === 1 ? Promise.resolve(f.projects) : read.promise));
  const loadWorkspace = f.renderer.window.crate.getAssetWorkspace;
  f.renderer.window.crate.getAssetWorkspace = projectId => projectId === 'a' ? workspace.promise : loadWorkspace(projectId);
  const older = f.click('a');
  await new Promise(setImmediate);
  const newer = f.click('b');
  workspace.resolve(await loadWorkspace('a'));
  await older;
  assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
  read.resolve(f.projects); await newer;
  assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'b');
  assert.equal(getElementTreeText(f.elements['existing-assets-modal-list']).includes('b.png'), true);
  assert.equal(f.decisions(), 0); assert.equal(f.packages(), 0);
});

for (const input of ['click', 'keyboard']) {
  test(`a later Settings section ${input} supersedes delayed Existing Assets notice navigation`, async () => {
    const pending = createDeferred();
    const f = existingNotificationFixture(() => pending.promise);
    const tabs = ['general', 'privacy'].map((name, index) => {
      const tab = f.document.createElement('button');
      tab.setAttribute('aria-controls', `settings-panel-${name}`);
      tab.setAttribute('aria-selected', String(index === 0));
      f.document.getElementById(`settings-panel-${name}`).hidden = index !== 0;
      f.elements['tab-settings'].appendChild(tab);
      assert.equal(tab.isConnected, true);
      assert.equal(f.elements['tab-settings'].contains(tab), true);
      return tab;
    });
    const queryAll = f.document.querySelectorAll.bind(f.document);
    f.document.querySelectorAll = selector => selector === '[data-settings-tab]' ? tabs : queryAll(selector);
    f.renderer.initializeSettingsNavigation();
    f.renderer.switchTab('settings');
    await new Promise(setImmediate);
    const clicking = f.click('b');
    if (input === 'click') { tabs[1].click(); tabs[1].focus(); }
    else tabs[0].dispatchEvent({type:'keydown', key:'ArrowDown', preventDefault() {}});
    pending.resolve(f.projects);
    await clicking;
    assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'a');
    assert.equal(f.elements['tab-settings'].classList.contains('active'), true);
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(f.elements['settings-panel-privacy'].hidden, false);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
    assert.equal(f.document.activeElement, tabs[1]);
    assert.equal(f.decisions(), 0); assert.equal(f.packages(), 0);
  });
}

// Olivia's three UI corrections: local DOM/CSS models, not native visual acceptance.
function attachOliviaReviewDescriptions(fixture) {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  for (const id of ['btn-include-all-existing', 'btn-skip-all-existing', 'btn-review-assets-continue']) {
    const tag = html.match(new RegExp(`<button\\b[^>]*id="${id}"[^>]*>([^<]*)</button>`));
    assert.ok(tag, id);
    const descriptionId = tag[0].match(/aria-describedby="([^"]+)"/)?.[1];
    if (id === 'btn-review-assets-continue') {
      assert.equal(descriptionId, undefined);
      fixture.document.querySelector(`#${id}`).textContent = tag[1];
      continue;
    }
    assert.ok(descriptionId, `${id} must associate visible guidance`);
    fixture.document.querySelector(`#${id}`).setAttribute('aria-describedby', descriptionId);
    const description = fixture.document.querySelector(`#${descriptionId}`);
    const paragraph = html.match(new RegExp(`<p\\b[^>]*id="${descriptionId}"[^>]*>([^<]*)</p>`));
    assert.ok(paragraph, descriptionId);
    assert.equal(description.isConnected, true);
  }
}

// With no "Include or Exclude" rows left there is no message: both batch
// buttons are hidden (and stay disabled) instead.
function assertNoPendingBatchControls(fixture) {
  const reason = fixture.elements['asset-review-batch-reason'];
  assert.equal(reason.textContent, '');
  assert.equal(reason.classList.contains('hidden'), true);
  ['btn-include-all-existing', 'btn-skip-all-existing'].forEach(id => {
    assert.equal(fixture.elements[id].classList.contains('hidden'), true);
    assert.equal(fixture.elements[id].disabled, true);
    assert.equal(fixture.elements[id].getAttribute('aria-describedby'), reason.id);
  });
}

function assertOliviaBulkReason(fixture, expected, disabled = [true, true]) {
  const reason = fixture.elements['asset-review-batch-reason'];
  assert.match(reason.textContent, expected);
  assert.equal(reason.classList.contains('hidden'), false);
  ['btn-include-all-existing', 'btn-skip-all-existing'].forEach((id, index) => {
    assert.equal(fixture.elements[id].disabled, disabled[index]);
    assert.equal(fixture.elements[id].getAttribute('aria-describedby'), reason.id);
  });
}

test('Olivia UI: disabled primary CSS wins the cascade while enabled Add All retains its appearance', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // Evaluate the actual flat rules that can match the bulk buttons, including
  // source order and class/pseudo-class specificity. No layout/paint claim.
  const rules = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const selector of match[1].trim().split(/\s*,\s*/)) {
      if (!selector.includes('.asset-batch-button')) continue;
      assert.match(selector, /^\.asset-batch-button(?:\.primary)?(?::disabled|:focus-visible|:hover:not\(:disabled\))?$/);
      const declarations = Object.fromEntries(match[2].trim().split(';').filter(value => value.trim()).map(value => {
        const colon = value.indexOf(':');
        return [value.slice(0, colon).trim(), value.slice(colon + 1).trim()];
      }));
      rules.push({ selector, declarations });
    }
  }
  const compute = (primary, disabled, focused = false, hovered = false) => {
    const winners = {};
    for (const { selector, declarations } of rules) {
      if (selector.includes('.primary') && !primary) continue;
      if (selector.includes(':focus-visible') && !focused) continue;
      if (selector.includes(':hover') && (!hovered || disabled)) continue;
      if (selector.endsWith(':disabled') && !disabled) continue;
      const specificity = (selector.match(/\.[\w-]+/g) || []).length +
        (selector.includes(':focus-visible') ? 1 : 0) +
        (selector.includes(':hover') ? 1 : 0) + (selector.includes(':disabled') ? 1 : 0);
      for (const [property, value] of Object.entries(declarations)) {
        if (!winners[property] || winners[property].specificity <= specificity) winners[property] = { value, specificity };
      }
    }
    return Object.fromEntries(Object.entries(winners).map(([key, winner]) => [key, winner.value]));
  };
  for (const primary of [false, true]) for (const focused of [false, true]) {
    const disabled = compute(primary, true, focused, true);
    assert.equal(disabled.background, 'var(--gray-50)');
    assert.equal(disabled.color, 'var(--gray-300)');
    assert.equal(disabled.cursor, 'not-allowed');
  }
  const enabled = compute(true, false);
  assert.equal(enabled.background, 'var(--black)');
  assert.equal(enabled.color, 'var(--white)');
  assert.equal(enabled.cursor, 'pointer');
});

for (const kind of ['needs-save-opened', 'unidentified']) {
  test(`Olivia UI: ${kind} bulk reason is associated and decisions leave rows untouched`, async () => {
    const project = createPendingBatchProject(`olivia-${kind}`);
    project.pendingFiles = kind === 'unidentified'
      ? [{ name: 'Unidentified.png', captureState: 'pending' }]
      : project.pendingFiles.slice(0, 2).map((file, index) => ({ ...file, captureState: index ? 'observed' : 'needs-save' }));
    const before = cloneTestValue(project);
    const f = await loadPendingBatchFixture({ project });
    attachOliviaReviewDescriptions(f);
    if (kind === 'unidentified') assertOliviaBulkReason(f, /cannot identify which files/);
    else assertNoPendingBatchControls(f);
    assert.equal(await f.renderer.submitAssetReviewBatchDecision('include'), false);
    assert.equal(await f.renderer.submitAssetReviewBatchDecision('skip'), false);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.getPersisted(), before);
    // A new authoritative eligible row clears the former disabled reason.
    project.pendingFiles = createPendingBatchProject().pendingFiles.slice(0, 1);
    vm.runInContext('state.assetWorkspace = null', f.renderer);
    f.renderer.updateAssetReviewBatchControls(project, [], 0);
    assert.equal(f.elements['btn-include-all-existing'].disabled, false);
    assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
    assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
    assert.equal(f.elements['asset-review-batch-reason'].classList.contains('hidden'), true);
  });
}

test('Olivia UI: Existing Assets reasons follow actual included counts and clear for partial inclusion', () => {
  const f = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(f.document);
  attachOliviaReviewDescriptions(f);
  const project = { id: 'olivia-existing', pendingFiles: [] };
  const assets = [{ name: 'C.png' }, { name: 'D.png' }];
  renderer.updateAssetReviewBatchControls(project, [], 0);
  assertOliviaBulkReason(f, /No existing assets/);
  renderer.updateAssetReviewBatchControls(project, assets, 2);
  assertOliviaBulkReason(f, /already included/, [true, false]);
  renderer.updateAssetReviewBatchControls(project, assets, 0);
  assertOliviaBulkReason(f, /No existing assets are included/, [false, true]);
  renderer.updateAssetReviewBatchControls(project, assets, 1);
  assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
  assert.equal(f.elements['asset-review-batch-reason'].classList.contains('hidden'), true);
  assert.equal(f.elements['btn-include-all-existing'].disabled, false);
  assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
});

test('Olivia UI: busy mixed batch explains both controls and preserves unresolved and independent selections', async () => {
  const held = createDeferred();
  const project = createPendingBatchProject('olivia-mixed');
  project.files.push(...['C', 'D', 'Shared'].map(name => ({ path: `/synthetic/${name}.png`, name: `${name}.png`, included: true, assetOrigin: 'existing', projectRole: 'asset' })));
  project.workingSourceSelection = { selectedSourceIds: ['C', 'D'], unresolved: ['A', 'B'] };
  project.pendingFiles[1].captureState = 'needs-save';
  project.pendingFiles[2].captureState = 'observed';
  project.pendingFiles[3] = { name: 'No target.png', captureState: 'pending' };
  const before = cloneTestValue(project);
  const f = await loadPendingBatchFixture({ project, beforeAccept: () => held.promise });
  attachOliviaReviewDescriptions(f);
  // The mixed list includes a Needs Save row, so the line names the rows the buttons act on.
  assertOliviaBulkReason(f, /^Include All and Exclude All apply only to rows marked Include or Exclude\.$/, [false, false]);
  const action = f.renderer.submitAssetReviewBatchDecision('include');
  assertOliviaBulkReason(f, /Updating assets.*Wait/);
  assert.equal(await f.renderer.submitAssetReviewBatchDecision('skip'), undefined);
  assertOliviaBulkReason(f, /Updating assets.*Wait/);
  assert.equal(f.calls.length, 1);
  held.resolve();
  assert.equal(await action, true);
  assert.deepEqual(f.calls.map(call => call.target), [before.pendingFiles[0].path]);
  assert.deepEqual(f.getPersisted().pendingFiles, before.pendingFiles.slice(1));
  assert.deepEqual(f.getPersisted().files.slice(0, before.files.length), before.files);
  assert.deepEqual(f.getPersisted().workingSourceSelection, before.workingSourceSelection);
  assert.deepEqual(f.getPersisted().assetBaseline, before.assetBaseline);
  assertOliviaBulkReason(f, /cannot identify which files/);
});

test('Olivia UI: stale project batch completion cannot replace the current eligibility explanation', async () => {
  const held = createDeferred();
  const f = await loadPendingBatchFixture({ id: 'olivia-old-project', beforeAccept: () => held.promise });
  attachOliviaReviewDescriptions(f);
  const action = f.renderer.submitAssetReviewBatchDecision('include');
  f.renderer.otherProject = { id: 'olivia-new-project', files: [], pendingFiles: [] };
  vm.runInContext("state.projects.push(otherProject); setSelectedProject(otherProject.id);", f.renderer);
  f.renderer.window.crate.getAssetWorkspace = async () => ({ projectId: 'olivia-new-project', files: [], pendingFiles: [] });
  await f.renderer.renderFiles();
  const currentReason = f.elements['asset-review-batch-reason'].textContent;
  const currentProjects = JSON.stringify(vm.runInContext('state.projects', f.renderer));
  assertOliviaBulkReason(f, /No existing assets/);
  held.resolve();
  assert.equal(await action, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.elements['btn-include-all-existing'].disabled, true,
    'C1 current B include control must remain disabled after retired A cleanup');
  assertOliviaBulkReason(f, /No existing assets/);
  assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
  assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
  for (const id of ['btn-include-all-existing', 'btn-skip-all-existing']) {
    assert.equal(f.elements[id].getAttribute('aria-busy'), 'false');
    assert.equal(f.elements[id].classList.contains('is-action-busy'), false);
  }
  assert.equal(f.elements['asset-review-batch-reason'].textContent, currentReason);
  assert.equal(vm.runInContext('state.selectedProjectId', f.renderer), 'olivia-new-project');
  assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), currentProjects);
});

for (const baseline of ['awaiting-first-scan', 'invalid', 'unknown']) {
  test(`Olivia UI: ${baseline} baseline recovery keeps Package Review unavailable without inventing file failures`, async () => {
    const f = createInteractiveRendererDom();
    const project = createPendingBatchProject(`olivia-baseline-${baseline}`);
    if (baseline === 'unknown') delete project.assetBaseline;
    else project.assetBaseline = { status: baseline };
    let packages = 0;
    const renderer = loadRendererHelpers(f.document, { crate: {
      preparePackageReview: async () => ({ error: 'asset_baseline_scan_incomplete', diagnostics: {
        failurePhase: 'pre-package-discovery', candidateCount: 2,
        sourcePath: '/synthetic/private/untrusted.ai', token: 'private-sentinel',
      } }),
      getProjects: async () => [project],
      packageProject: async () => { packages += 1; },
    } });
    renderer.testProject = project;
    vm.runInContext("state.projects=[testProject]; state.selectedProjectId=testProject.id; state.settings={namingTemplate:'{Project}'}; state.packageReviewToken='old-token';", renderer);
    const before = cloneTestValue(project);
    assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
    const message = f.elements['modal-package-review-message'].textContent;
    assert.match(message, /^File verification incomplete\. Open Review to resolve Needs Save or Needs attention\./);
    assert.doesNotMatch(message, /Saving alone|controls offered for each item|No package was created/);
    assert.match(message, /Diagnostic: code asset_baseline_scan_incomplete/);
    assert.doesNotMatch(message, /untrusted.ai|private-sentinel|\/synthetic|Working.ai|automatically|re-add/);
    assert.equal(f.elements['btn-confirm-package'].disabled, true);
    assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
    assert.equal(f.elements['package-review-ready'].textContent, 'Review required');
    await renderer.confirmPackage();
    assert.equal(packages, 0);
    assert.deepEqual(project, before);
    assert.equal(vm.runInContext('state.lastPackagedPath', renderer), null);
  });
}

for (const mode of ['unresolved', 'resolved', 'empty']) {
  test(`Olivia UI: Back to Project is close-only and restores focus for ${mode} Review`, async () => {
    const f = createInteractiveRendererDom();
    attachOliviaReviewDescriptions(f);
    const project = createPendingBatchProject(`olivia-exit-${mode}`);
    if (mode !== 'unresolved') project.pendingFiles = [];
    if (mode === 'empty') project.files = [];
    if (mode === 'unresolved') project.assetBaseline = { status: 'awaiting-first-scan' };
    project.workingSourceSelection = { selectedSourceIds: ['C', 'D'], shared: ['asset'] };
    const mutations = [];
    const renderer = loadRendererHelpers(f.document, { crate: {
      getProjects: async () => [project],
      preparePackageReview: async () => ({ error: 'asset_baseline_scan_incomplete' }),
      acceptPending: async () => mutations.push('accept'), rejectPending: async () => mutations.push('skip'),
      setExistingAssetsDecision: async () => mutations.push('existing'), packageProject: async () => mutations.push('package'),
    } });
    renderer.testProject = project;
    vm.runInContext("state.projects=[testProject]; state.selectedProjectId=testProject.id; state.settings={namingTemplate:'{Project}'};", renderer);
    renderer.setupEventListeners();
    await renderer.renderFiles();
    renderer.openAssetReviewWorkspace();
    const before = JSON.stringify(vm.runInContext('({projects:state.projects, workspace:state.assetWorkspace, token:state.packageReviewToken})', renderer));
    assert.equal(f.elements['btn-review-assets-continue'].textContent, 'Back to Project');
    assert.equal(f.elements['asset-review-exit-reason'], undefined);
    f.elements['btn-review-assets-continue'].click();
    assert.equal(vm.runInContext('state.assetReviewOpen', renderer), false);
    assert.equal(f.elements['asset-review-workspace'].classList.contains('hidden'), true);
    assert.equal(f.elements['project-dashboard'].classList.contains('hidden'), false);
    assert.equal(f.document.activeElement, f.elements['btn-review-assets']);
    assert.equal(JSON.stringify(vm.runInContext('({projects:state.projects, workspace:state.assetWorkspace, token:state.packageReviewToken})', renderer)), before);
    assert.deepEqual(mutations, []);
    if (mode === 'unresolved') {
      assert.equal(await renderer.showPackageModal({ runPreScan: false }), false);
      assert.equal(f.elements['btn-confirm-package'].disabled, true);
      assert.equal(vm.runInContext('state.packageReviewToken', renderer), null);
      assert.deepEqual(mutations, []);
    }
  });
}

function assertC1Busy(f, busy) {
  for (const id of ['btn-include-all-existing', 'btn-skip-all-existing']) {
    assert.equal(f.elements[id].isConnected, true);
    assert.equal(f.elements[id].getAttribute('aria-busy'), String(busy));
    assert.equal(f.elements[id].classList.contains('is-action-busy'), busy);
    assert.equal(f.elements[id].getAttribute('aria-describedby'), 'asset-review-batch-reason');
    assert.equal(f.elements[id].dataset.actionIdleLabel, undefined);
  }
}

for (const decision of ['include', 'skip']) for (const rejected of [false, true]) {
  test(`C1: still-signed-out ${decision} cleanup stays inaccessible (reject=${rejected})`, async () => {
    const held = createDeferred();
    const calls = [];
    const f = accountModalFixture({ [decision === 'include' ? 'acceptPending' : 'rejectPending']: async (_id, target) => {
      calls.push(target); return held.promise;
    } });
    attachOliviaReviewDescriptions(f);
    const before = cloneTestValue(f.project);
    await f.renderer.ensureProjectAssetWorkspace(f.project);
    const action = f.renderer.submitPendingAssetsBatchDecision(decision, f.project, [{ target: 'first' }, { target: 'second' }]);
    vm.runInContext("acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}})", f.renderer);
    if (rejected) held.reject(new Error('retired request'));
    else held.resolve(decision === 'include' ? { files: [{ name: 'STALE.png' }], pendingFiles: [] } : []);
    assert.equal(await action, false);
    assert.deepEqual(calls, ['first']);
    assertOliviaBulkReason(f, /Sign in to review assets/);
    assertC1Busy(f, false);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    assert.deepEqual(cloneTestValue(vm.runInContext('state.projects', f.renderer)), [before]);
    assert.equal(await f.renderer.submitPendingAssetsBatchDecision(decision, f.project, [{ target: 'second' }]), false);
    assert.deepEqual(calls, ['first']);
  });
}

for (const rejected of [false, true]) {
  test(`C1: A to B to A retires the earlier selection without admitting a same-key duplicate (reject=${rejected})`, async () => {
    const held = createDeferred(), fresh = createDeferred();
    const project = createPendingBatchProject('c1-return-A');
    project.files.push(...['C', 'D'].map(name => ({ name: `${name}.png`, path: `/synthetic/${name}.png`,
      assetOrigin: 'existing', projectRole: 'asset' })));
    const f = await loadPendingBatchFixture({ project });
    attachOliviaReviewDescriptions(f);
    const retained = vm.runInContext('state.assetWorkspace', f.renderer);
    assert.equal(retained.files.filter(file => file.assetOrigin === 'existing').length, 2);
    assert.equal(retained.files.some(file => file.excluded === true), false);
    const calls = [];
    f.renderer.window.crate.acceptPending = async (_id, target) => { calls.push(target); return held.promise; };
    const action = f.renderer.submitAssetReviewBatchDecision('include');
    f.renderer.setSelectedProject('c1-B');
    f.renderer.currentA = { ...cloneTestValue(f.project), pendingFiles: [], excludedAssetKeys: ['/synthetic/D.png'],
      workingSourceSelection: { selected: ['C', 'D'], unresolvedPairs: ['A/B'], shared: ['Shared.png'] } };
    vm.runInContext('state.projects=[currentA]; setSelectedProject(currentA.id);', f.renderer);
    assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), retained);
    let workspaceReads = 0;
    f.renderer.window.crate.getAssetWorkspace = async id => {
      assert.equal(id, project.id); workspaceReads += 1; return fresh.promise;
    };
    const refresh = f.renderer.renderFiles();
    assert.equal(workspaceReads, 1);
    assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), retained);
    assert.equal(vm.runInContext('assetWorkspaceLoadedRequestId !== assetWorkspaceRequestId', f.renderer), true);
    const before = JSON.stringify(vm.runInContext('state.projects', f.renderer));
    assert.equal(await f.renderer.submitAssetReviewBatchDecision('include'), undefined);
    assert.equal(calls.length, 1);
    if (rejected) held.reject(new Error('retired request'));
    else held.resolve({ files: [{ name: 'STALE.png' }], pendingFiles: [] });
    assert.equal(await action, false);
    assert.equal(calls.length, 1);
    assert.equal(f.elements['btn-skip-all-existing'].disabled, true,
      'SEC-S1-001 held fresh A projection must not enable Skip from retained C/D rows');
    assertOliviaBulkReason(f, /Current asset review is unavailable/, [true, true]);
    assertC1Busy(f, false);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), before);
    assert.equal(vm.runInContext("rendererActionsInFlight.has('asset-review-batch:c1-return-A')", f.renderer), false);
    assert.equal(workspaceReads, 1, 'retired cleanup must not fetch another workspace');
    const currentWorkspace = { ...cloneTestValue(retained), pendingFiles: [], files: retained.files.map(file => ({
      ...file, included: file.visualIdentity !== '/synthetic/D.png', excluded: file.visualIdentity === '/synthetic/D.png',
    })) };
    fresh.resolve(currentWorkspace);
    await refresh;
    assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), currentWorkspace);
    assert.equal(f.elements['btn-include-all-existing'].disabled, false);
    assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
    assert.equal(f.elements['asset-review-batch-reason'].classList.contains('hidden'), true);
    assertC1Busy(f, false);
    assert.equal(workspaceReads, 1);
    assert.equal(calls.length, 1);
    assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), before);
  });
}

for (const newerDecision of ['include', 'skip']) {
  test(`C1: retired A cleanup preserves newer B ${newerDecision} ownership and duplicate suppression`, async () => {
    const heldA = createDeferred(), heldB = createDeferred();
    const f = await loadPendingBatchFixture({ id: 'c1-owned-A' });
    attachOliviaReviewDescriptions(f);
    const b = createPendingBatchProject('c1-owned-B');
    b.pendingFiles = b.pendingFiles.slice(0, 1);
    const calls = [];
    const invoke = async (projectId, target) => { calls.push([projectId, target]); return projectId === f.project.id ? heldA.promise : heldB.promise; };
    f.renderer.window.crate.acceptPending = invoke;
    f.renderer.window.crate.rejectPending = invoke;
    f.renderer.window.crate.getProjects = async () => cloneTestValue([f.project, b]);
    const bridgeB = createPendingBatchBridge(b);
    const getWorkspaceA = f.renderer.window.crate.getAssetWorkspace;
    f.renderer.window.crate.getAssetWorkspace = id => id === b.id ? bridgeB.bridge.getAssetWorkspace(id) : getWorkspaceA(id);
    const actionA = f.renderer.submitAssetReviewBatchDecision('include');
    f.renderer.projectB = b;
    vm.runInContext('state.projects.push(projectB); setSelectedProject(projectB.id);', f.renderer);
    await f.renderer.ensureProjectAssetWorkspace(b);
    const actionB = f.renderer.submitAssetReviewBatchDecision(newerDecision);
    assert.equal(calls.length, 2);
    assertOliviaBulkReason(f, /Updating assets/);
    assertC1Busy(f, true);
    const before = JSON.stringify(vm.runInContext('state.projects', f.renderer));
    heldA.resolve({ files: [{ name: 'STALE.png' }], pendingFiles: [] });
    assert.equal(await actionA, false);
    assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), before);
    assertOliviaBulkReason(f, /Updating assets/);
    assertC1Busy(f, true);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All (1)');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All (1)');
    assert.equal(vm.runInContext("rendererActionsInFlight.has('asset-review-batch:c1-owned-B')", f.renderer), true);
    assert.equal(await f.renderer.submitAssetReviewBatchDecision(newerDecision), undefined);
    assert.equal(calls.length, 2);
    // Current B fails normally: its rows remain available and its own cleanup retires busy state.
    heldB.resolve(null);
    assert.equal(await actionB, false);
    assertC1Busy(f, false);
    assert.equal(f.elements['btn-include-all-existing'].disabled, false);
    assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
    assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
    assert.equal(vm.runInContext("rendererActionsInFlight.has('asset-review-batch:c1-owned-B')", f.renderer), false);
  });
}

test('C1: removed current project stays disabled when a retired action settles', async () => {
  const held = createDeferred();
  const f = await loadPendingBatchFixture({ id: 'c1-no-project', beforeAccept: () => held.promise });
  attachOliviaReviewDescriptions(f);
  const action = f.renderer.submitAssetReviewBatchDecision('include');
  f.renderer.setSelectedProject(null);
  held.resolve();
  assert.equal(await action, false);
  assert.equal(f.calls.length, 1);
  assertOliviaBulkReason(f, /Select a project to review assets/);
  assertC1Busy(f, false);
  assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
  assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
});

for (const decision of ['include', 'skip']) for (const outcome of ['success', 'error']) {
  test(`C1: current pending ${decision} ${outcome} cleanup preserves unrelated state and usable eligibility`, async () => {
    const held = createDeferred();
    const project = createPendingBatchProject(`c1-current-${decision}-${outcome}`);
    project.pendingFiles = project.pendingFiles.slice(0, 3);
    project.pendingFiles[1].captureState = 'needs-save';
    project.pendingFiles[2].captureState = 'observed';
    project.files.push(...['C', 'D', 'Shared'].map(name => ({ name: `${name}.png`, path: `/synthetic/${name}.png`, assetOrigin: 'existing', projectRole: 'asset' })));
    project.workingSourceSelection = { selected: ['C', 'D'], unresolvedPairs: ['A/B'] };
    const f = await loadPendingBatchFixture({ project });
    attachOliviaReviewDescriptions(f);
    const method = decision === 'include' ? 'acceptPending' : 'rejectPending';
    const original = f.renderer.window.crate[method];
    let calls = 0;
    f.renderer.window.crate[method] = async (...args) => {
      calls += 1; await held.promise;
      if (outcome === 'error') throw new Error('synthetic current decision failure');
      return original(...args);
    };
    const before = cloneTestValue(f.getPersisted());
    const action = f.renderer.submitAssetReviewBatchDecision(decision);
    assertOliviaBulkReason(f, /Updating assets/);
    assertC1Busy(f, true);
    assert.equal(await f.renderer.submitAssetReviewBatchDecision(decision), undefined);
    assert.equal(calls, 1);
    held.resolve();
    assert.equal(await action, outcome === 'success');
    assertC1Busy(f, false);
    assert.equal(calls, 1);
    assert.deepEqual(f.getPersisted().files.slice(0, before.files.length), before.files);
    assert.deepEqual(f.getPersisted().workingSourceSelection, before.workingSourceSelection);
    assert.deepEqual(f.getPersisted().assetBaseline, before.assetBaseline);
    if (outcome === 'success') {
      assertNoPendingBatchControls(f);
      assert.deepEqual(f.getPersisted().pendingFiles, before.pendingFiles.slice(1));
    } else {
      assertOliviaBulkReason(f, /^Include All and Exclude All apply only to rows marked Include or Exclude\.$/, [false, false]);
      assert.deepEqual(f.getPersisted(), before);
    }
  });
}

for (const decision of ['include', 'skip']) for (const outcome of ['success', 'error']) {
  test(`C1: current Existing Assets ${decision} ${outcome} cleanup uses refreshed inclusion`, async () => {
    const held = createDeferred();
    const f = createInteractiveRendererDom();
    const project = createPendingBatchProject(`c1-existing-${decision}-${outcome}`);
    project.pendingFiles = [];
    project.files.push({ name: 'C.png', path: '/synthetic/C.png', assetOrigin: 'existing', projectRole: 'asset' },
      { name: 'D.png', path: '/synthetic/D.png', assetOrigin: 'existing', projectRole: 'asset' });
    project.excludedAssetKeys = ['/synthetic/D.png'];
    const before = cloneTestValue(project);
    let saved = cloneTestValue(project), calls = 0;
    const renderer = loadRendererHelpers(f.document, { crate: {
      setExistingAssetsDecision: async () => {
        calls += 1; await held.promise;
        if (outcome === 'error') throw new Error('synthetic current Existing Assets failure');
        saved.excludedAssetKeys = decision === 'include' ? [] : ['/synthetic/C.png', '/synthetic/D.png'];
        return { success: true };
      },
      getProjects: async () => [cloneTestValue(saved)],
    } });
    f.renderer = renderer; renderer.testProject = project;
    vm.runInContext('state.projects=[testProject];state.selectedProjectId=testProject.id;', renderer);
    await renderer.renderFiles();
    attachOliviaReviewDescriptions(f);
    const action = renderer.submitAssetReviewBatchDecision(decision);
    assertOliviaBulkReason(f, /Updating assets/); assertC1Busy(f, true);
    assert.equal(await renderer.submitAssetReviewBatchDecision(decision), undefined);
    held.resolve();
    assert.equal(await action, outcome === 'success');
    assert.equal(calls, 1); assertC1Busy(f, false);
    assert.deepEqual(saved.files, before.files);
    assert.deepEqual(saved.assetBaseline, before.assetBaseline);
    if (outcome === 'error') {
      assert.deepEqual(saved, before);
      assert.equal(f.elements['btn-include-all-existing'].disabled, false);
      assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
      assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
    } else assertOliviaBulkReason(f, decision === 'include' ? /already included/ : /No existing assets are included/,
      decision === 'include' ? [true, false] : [false, true]);
  });
}

for (const phase of ['decision', 'project-read']) {
  test(`C1: retired Existing Assets ${phase} cannot merge stale projects or reset current controls`, async () => {
    const held = createDeferred();
    const f = accountModalFixture({
      setExistingAssetsDecision: async () => phase === 'decision' ? held.promise : { success: true },
      getProjects: async () => held.promise,
    });
    attachOliviaReviewDescriptions(f);
    let reading;
    const readStarted = new Promise(resolve => { reading = resolve; });
    if (phase === 'project-read') f.renderer.window.crate.getProjects = () => { reading(); return held.promise; };
    await f.renderer.ensureProjectAssetWorkspace(f.project);
    const action = f.renderer.submitExistingAssetsBatchDecision('skip');
    if (phase === 'project-read') await readStarted;
    f.renderer.otherProject = { id: 'c1-existing-B', files: [], pendingFiles: [] };
    vm.runInContext('state.projects=[otherProject];setSelectedProject(otherProject.id);', f.renderer);
    await f.renderer.renderFiles();
    held.resolve(phase === 'decision' ? { success: true } : [{ id: 'STALE', files: [] }]);
    assert.equal(await action, false);
    assert.deepEqual(cloneTestValue(vm.runInContext('state.projects', f.renderer)), [f.renderer.otherProject]);
    assertOliviaBulkReason(f, /No existing assets/); assertC1Busy(f, false);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
  });
}

test('C1: generic Watch Add Files and Package Review action cleanup keeps its original default contract', async () => {
  const f = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(f.document);
  for (const key of ['watch:current', 'add-files:current', 'package-review:current']) for (const rejected of [false, true]) {
    const held = createDeferred(), button = f.document.querySelector('#btn-package');
    button.textContent = 'Original label';
    const action = renderer.runRendererAction(key, button, 'Working', () => held.promise, 'Original label');
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, 'Working');
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(await renderer.runRendererAction(key, button, 'Wrong', () => assert.fail('duplicate ran')), undefined);
    if (rejected) {
      const rejection = assert.rejects(action, /synthetic generic failure/);
      held.reject(new Error('synthetic generic failure')); await rejection;
    } else { held.resolve('done'); assert.equal(await action, 'done'); }
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Original label');
    assert.equal(button.getAttribute('aria-busy'), 'false');
    assert.equal(button.classList.contains('is-action-busy'), false);
  }
});

async function createSecProjectionFixture() {
  const project = createPendingBatchProject('sec-projection-A');
  project.pendingFiles = [];
  project.files.push(...['C', 'D'].map(name => ({ name: `${name}.png`, path: `/synthetic/${name}.png`,
    assetOrigin: 'existing', projectRole: 'asset' })));
  const f = await loadPendingBatchFixture({ project });
  attachOliviaReviewDescriptions(f);
  vm.runInContext("accountStatus={revision:1,state:'signed_in',canUseWorkspace:true,identity:{id:'A'}};", f.renderer);
  // The account identity is initialized before a fresh producer publishes its receipt.
  await f.renderer.renderFiles();
  assertOliviaBulkReason(f, /already included/, [true, false]);
  return f;
}

for (const invalidation of ['account', 'selection', 'generation', 'request', 'loaded-receipt', 'project-object', 'workspace-object']) {
  test(`SEC-S1-001: ${invalidation} invalidates bulk projection until a fresh producer publishes`, async () => {
    const f = await createSecProjectionFixture();
    const priorWorkspace = vm.runInContext('state.assetWorkspace', f.renderer);
    const fresh = createDeferred();
    let reads = 0;
    f.renderer.window.crate.getAssetWorkspace = async id => { assert.equal(id, f.project.id); reads += 1; return fresh.promise; };
    let refresh = null;
    if (invalidation === 'account') {
      vm.runInContext("acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}});acceptAccountSnapshot({revision:3,state:'signed_in',canUseWorkspace:true,identity:{id:'B'}});", f.renderer);
    } else if (invalidation === 'selection') {
      f.renderer.setSelectedProject('sec-projection-B'); f.renderer.setSelectedProject(f.project.id);
    } else if (invalidation === 'generation') f.renderer.setAssetReviewProject('sec-retired-workspace');
    else if (invalidation === 'request') refresh = f.renderer.renderFiles();
    else if (invalidation === 'loaded-receipt') vm.runInContext('assetWorkspaceLoadedRequestId = 0;', f.renderer);
    else if (invalidation === 'project-object') {
      f.renderer.replacementProject = cloneTestValue(f.project);
      vm.runInContext('state.projects=[replacementProject];', f.renderer);
    } else {
      f.renderer.replacementWorkspace = cloneTestValue(priorWorkspace);
      vm.runInContext('state.assetWorkspace=replacementWorkspace;', f.renderer);
    }
    const current = vm.runInContext('state.projects[0]', f.renderer);
    if (!['account', 'selection', 'generation', 'request'].includes(invalidation)) f.renderer.reconcileCurrentAssetReviewBatchControls();
    assertOliviaBulkReason(f, /Current asset review is unavailable/);
    assertC1Busy(f, false);
    assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
    assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    assert.equal(reads, invalidation === 'request' ? 1 : 0, 'projection cleanup is synchronous and never fetches');
    const decisionCalls = [];
    for (const method of ['setExistingAssetsDecision', 'acceptPending', 'rejectPending']) {
      f.renderer.window.crate[method] = async (...args) => { decisionCalls.push([method, ...args]); return null; };
    }
    const recordsBeforeAdmission = JSON.stringify(vm.runInContext('state.projects', f.renderer));
    for (const decision of ['include', 'skip']) {
      assert.equal(await f.renderer.submitAssetReviewBatchDecision(decision), false);
      assert.equal(await f.renderer.submitExistingAssetsBatchDecision(decision), false);
      assert.equal(await f.renderer.submitPendingAssetsBatchDecision(decision, current, [{ target: 'pending-sentinel' }]), false);
    }
    assert.deepEqual(decisionCalls, []);
    assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), recordsBeforeAdmission);
    assert.equal(reads, invalidation === 'request' ? 1 : 0);
    if (!refresh) refresh = f.renderer.renderFiles();
    assert.equal(reads, 1);
    const published = { ...cloneTestValue(priorWorkspace), files: priorWorkspace.files.map(file => ({
      ...file, included: file.visualIdentity !== '/synthetic/D.png', excluded: file.visualIdentity === '/synthetic/D.png',
    })) };
    fresh.resolve(published); await refresh;
    assert.equal(vm.runInContext('state.projects[0]', f.renderer), current);
    assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(current), published);
    assert.equal(f.elements['btn-include-all-existing'].disabled, false);
    assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
    assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
    assertC1Busy(f, false);
    assert.equal(reads, 1);
  });
}

for (const failure of ['null', 'rejected']) {
  test(`SEC-S1-001: ${failure} workspace read cannot turn display fallback into bulk authority`, async () => {
    const f = await createSecProjectionFixture();
    const good = cloneTestValue(vm.runInContext('state.assetWorkspace', f.renderer));
    let reads = 0;
    f.renderer.window.crate.getAssetWorkspace = async () => {
      reads += 1;
      if (failure === 'rejected') throw new Error('synthetic unavailable projection');
      return null;
    };
    await f.renderer.renderFiles();
    assert.equal(vm.runInContext('displayOnlyAssetWorkspaces.has(state.assetWorkspace)', f.renderer), true);
    assertOliviaBulkReason(f, /Current asset review is unavailable/); assertC1Busy(f, false);
    f.renderer.reconcileCurrentAssetReviewBatchControls();
    assert.equal(reads, 1);
    assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(f.project), null);
    const decisionCalls = [];
    for (const method of ['setExistingAssetsDecision', 'acceptPending', 'rejectPending']) {
      f.renderer.window.crate[method] = async (...args) => { decisionCalls.push([method, ...args]); return null; };
    }
    const recordsBeforeAdmission = JSON.stringify(vm.runInContext('state.projects', f.renderer));
    for (const decision of ['include', 'skip']) {
      assert.equal(await f.renderer.submitAssetReviewBatchDecision(decision), false);
      assert.equal(await f.renderer.submitExistingAssetsBatchDecision(decision), false);
      assert.equal(await f.renderer.submitPendingAssetsBatchDecision(decision, f.project, [{ target: 'pending-sentinel' }]), false);
    }
    assert.deepEqual(decisionCalls, []);
    assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), recordsBeforeAdmission);
    assert.equal(reads, 1, 'display-only admission does not acquire authority');
    f.renderer.window.crate.getAssetWorkspace = async () => { reads += 1; return good; };
    await f.renderer.renderFiles();
    assert.equal(reads, 2);
    assertOliviaBulkReason(f, /already included/, [true, false]); assertC1Busy(f, false);
  });
}

test('SEC-S1-001: ensure workspace publishes a fresh receipt after selection retirement and reuses only its current projection', async () => {
  const f = await createSecProjectionFixture();
  const old = vm.runInContext('state.assetWorkspace', f.renderer);
  const fresh = createDeferred(); let reads = 0;
  f.renderer.window.crate.getAssetWorkspace = async () => { reads += 1; return fresh.promise; };
  assert.equal(await f.renderer.ensureProjectAssetWorkspace(f.project), old);
  assert.equal(reads, 0);
  f.renderer.setSelectedProject('sec-B'); f.renderer.setSelectedProject(f.project.id);
  const ensure = f.renderer.ensureProjectAssetWorkspace(f.project);
  assert.equal(reads, 1);
  assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), old);
  assertOliviaBulkReason(f, /Current asset review is unavailable/); assertC1Busy(f, false);
  const current = { ...cloneTestValue(old), files: old.files.map(file => ({
    ...file, included: file.visualIdentity !== '/synthetic/D.png', excluded: file.visualIdentity === '/synthetic/D.png',
  })) };
  fresh.resolve(current);
  assert.equal(await ensure, current);
  assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(f.project), current);
  assert.equal(f.elements['btn-include-all-existing'].disabled, false);
  assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
  assertC1Busy(f, false);
  assert.equal(await f.renderer.ensureProjectAssetWorkspace(f.project), current);
  assert.equal(reads, 1);
});

test('SEC-S1-001: retired A cannot clear newer B busy ownership during a held projection refresh', async () => {
  const oldDecision = createDeferred(), newDecision = createDeferred(), fresh = createDeferred();
  const f = await loadPendingBatchFixture({ id: 'sec-owned-A' });
  attachOliviaReviewDescriptions(f);
  const calls = [];
  f.renderer.window.crate.acceptPending = async (id, target) => { calls.push(['pending', id, target]); return oldDecision.promise; };
  const actionA = f.renderer.submitAssetReviewBatchDecision('include');
  const b = createPendingBatchProject('sec-owned-B'); b.pendingFiles = [];
  b.files.push(...['C', 'D'].map(name => ({ name: `${name}.png`, path: `/synthetic/${name}.png`, assetOrigin: 'existing', projectRole: 'asset' })));
  const bridge = createPendingBatchBridge(b);
  f.renderer.window.crate.getAssetWorkspace = bridge.bridge.getAssetWorkspace;
  f.renderer.projectB = b;
  vm.runInContext('state.projects.push(projectB); setSelectedProject(projectB.id);', f.renderer);
  await f.renderer.renderFiles();
  const priorWorkspace = vm.runInContext('state.assetWorkspace', f.renderer);
  f.renderer.window.crate.setExistingAssetsDecision = async (id, decision) => { calls.push(['existing', id, decision]); return newDecision.promise; };
  const actionB = f.renderer.submitAssetReviewBatchDecision('skip');
  let reads = 0;
  f.renderer.window.crate.getAssetWorkspace = async () => { reads += 1; return fresh.promise; };
  f.renderer.currentB = { ...cloneTestValue(b), excludedAssetKeys: ['/synthetic/D.png'] };
  vm.runInContext('state.projects=[currentB];', f.renderer);
  const refresh = f.renderer.renderFiles();
  assert.equal(reads, 1);
  assert.equal(vm.runInContext('state.assetWorkspace', f.renderer), priorWorkspace);
  const before = JSON.stringify(vm.runInContext('state.projects', f.renderer));
  oldDecision.resolve({ files: [{ name: 'STALE.png' }], pendingFiles: [] });
  assert.equal(await actionA, false);
  assertOliviaBulkReason(f, /Updating assets/); assertC1Busy(f, true);
  assert.equal(f.elements['btn-include-all-existing'].textContent, 'Include All Existing');
  assert.equal(f.elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
  assert.equal(vm.runInContext("rendererActionsInFlight.has('asset-review-batch:sec-owned-B')", f.renderer), true);
  assert.equal(await f.renderer.submitAssetReviewBatchDecision('skip'), undefined);
  assert.equal(calls.length, 2);
  newDecision.resolve({ success: false });
  assert.equal(await actionB, false);
  assertOliviaBulkReason(f, /Current asset review is unavailable/); assertC1Busy(f, false);
  assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), before);
  assert.equal(reads, 1);
  fresh.resolve({ ...cloneTestValue(priorWorkspace), files: priorWorkspace.files.map(file => ({
    ...file, included: file.visualIdentity !== '/synthetic/D.png', excluded: file.visualIdentity === '/synthetic/D.png',
  })) });
  await refresh;
  assert.equal(f.elements['btn-include-all-existing'].disabled, false);
  assert.equal(f.elements['btn-skip-all-existing'].disabled, false);
  assert.equal(f.elements['asset-review-batch-reason'].textContent, '');
  assertC1Busy(f, false);
  assert.equal(reads, 1); assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(vm.runInContext('state.projects', f.renderer)), before);
});


for (const identity of ['A', 'B']) {
  test(`COR-699E-001: actual account reentry holds bulk admission until fresh projection (identity=${identity})`, async () => {
    const f = await createSecProjectionFixture();
    f.project.workingSourceSelection = { selected: ['C', 'D'], unresolvedPairs: ['A/B'], shared: ['Shared.png'] };
    const priorWorkspace = vm.runInContext('state.assetWorkspace', f.renderer);
    const before = cloneTestValue(f.project);
    const reload = createDeferred(), fresh = createDeferred();
    const reloadReads = [], decisions = [];
    let workspaceReads = 0, reloadPublished = false;
    let saved = cloneTestValue(f.project);
    f.renderer.window.crate.getProjects = async () => {
      if (!reloadPublished) { reloadReads.push('projects'); return reload.promise; }
      return [cloneTestValue(saved)];
    };
    f.renderer.window.crate.getSettings = async () => { reloadReads.push('settings'); await reload.promise; return {}; };
    f.renderer.window.crate.getUsage = async () => { reloadReads.push('usage'); await reload.promise; return {}; };
    f.renderer.window.crate.getFigmaStatus = async () => ({ connected: false });
    f.renderer.window.crate.reportRendererStartupDataComplete = () => { reloadPublished = true; };
    f.renderer.window.crate.getAssetWorkspace = async id => {
      assert.equal(id, f.project.id); workspaceReads += 1;
      if (workspaceReads === 1) return fresh.promise;
      return { ...cloneTestValue(priorWorkspace), files: priorWorkspace.files.map(file => ({
        ...file, excluded: saved.excludedAssetKeys.includes(file.visualIdentity),
        included: !saved.excludedAssetKeys.includes(file.visualIdentity),
      })) };
    };
    f.renderer.window.crate.setExistingAssetsDecision = async (id, decision) => {
      decisions.push(['existing', id, decision]);
      saved.excludedAssetKeys = decision === 'skip' ? ['/synthetic/C.png', '/synthetic/D.png'] : [];
      return { success: true };
    };
    f.renderer.window.crate.acceptPending = async (...args) => { decisions.push(['pending-include', ...args]); return { pendingFiles: [] }; };
    f.renderer.window.crate.rejectPending = async (...args) => { decisions.push(['pending-skip', ...args]); return []; };
    f.renderer.setupEventListeners();
    vm.runInContext('accountStartupLoaded=true;renderAccount();', f.renderer);
    const skip = f.elements['btn-skip-all-existing'];
    assert.equal(skip.isConnected, true);
    assert.equal(skip.disabled, false);
    assert.equal(f.elements['app-main'].inert, false);
    assert.equal(f.elements['modal-existing-assets'].classList.contains('hidden'), true);
    assert.equal(f.elements['modal-package'].classList.contains('hidden'), true);
    assert.equal(f.project.pendingFiles.length, 0);
    assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(f.project), priorWorkspace);
    vm.runInContext("acceptAccountSnapshot({revision:2,state:'expired',canUseWorkspace:false,identity:{id:'A'}});", f.renderer);
    const expiredSkipDisabled = skip.disabled;
    const expiredReason = f.elements['asset-review-batch-reason'].textContent;
    assert.equal(f.elements['app-main'].inert, true);
    vm.runInContext(`acceptAccountSnapshot({revision:3,state:'signed_in',canUseWorkspace:true,identity:{id:'${identity}'}});`, f.renderer);
    assert.equal(f.elements['app-main'].inert, false);
    assert.deepEqual(reloadReads, ['projects', 'settings', 'usage']);
    assert.equal(reloadPublished, false);
    assert.equal(workspaceReads, 0);
    assert.equal(skip.disabled, true,
      'COR-699E-001 actual reentry must disable stale Skip before held account reload settles');
    assert.equal(expiredSkipDisabled, true);
    assert.match(expiredReason, /Sign in to review assets/);
    assertOliviaBulkReason(f, /Current asset review is unavailable/); assertC1Busy(f, false);
    assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(f.project), null);
    // The stub dispatches even disabled clicks: the real listener must also enforce admission.
    skip.click(); await new Promise(setImmediate);
    for (const decision of ['include', 'skip']) {
      assert.equal(await f.renderer.submitAssetReviewBatchDecision(decision), false);
      assert.equal(await f.renderer.submitExistingAssetsBatchDecision(decision), false);
      assert.equal(await f.renderer.submitPendingAssetsBatchDecision(decision, f.project, [{ target: 'pending-sentinel' }]), false);
    }
    assert.deepEqual(decisions, []);
    assert.deepEqual(cloneTestValue(vm.runInContext('state.projects', f.renderer)), [before]);
    assert.deepEqual(saved, before);
    assert.equal(workspaceReads, 0, 'admission does not acquire a workspace');
    reload.resolve([cloneTestValue(saved)]); await new Promise(setImmediate);
    assert.equal(reloadPublished, true);
    assert.equal(workspaceReads, 0, 'account reload alone is not asset projection acceptance');
    assertOliviaBulkReason(f, /Current asset review is unavailable/); assertC1Busy(f, false);
    const current = vm.runInContext('state.projects[0]', f.renderer);
    assert.equal(f.renderer.getCurrentAssetReviewBatchWorkspace(current), null);
    assert.equal(await f.renderer.submitExistingAssetsBatchDecision('skip'), false);
    const refresh = f.renderer.renderFiles();
    assert.equal(workspaceReads, 1);
    assert.equal(await f.renderer.submitAssetReviewBatchDecision('skip'), false);
    assert.equal(await f.renderer.submitPendingAssetsBatchDecision('include', current, [{ target: 'pending-sentinel' }]), false);
    assert.deepEqual(decisions, []);
    assertOliviaBulkReason(f, /Current asset review is unavailable/);
    fresh.resolve(cloneTestValue(priorWorkspace)); await refresh;
    assertOliviaBulkReason(f, /already included/, [true, false]); assertC1Busy(f, false);
    assert.ok(f.renderer.getCurrentAssetReviewBatchWorkspace(current));
    assert.equal(skip.listeners.click.length, 1);
    assert.equal(await skip.listeners.click[0]({ type: 'click', target: skip }), true);
    assert.deepEqual(decisions, [['existing', f.project.id, 'skip']]);
    assert.equal(workspaceReads, 2);
    assertOliviaBulkReason(f, /No existing assets are included/, [false, true]); assertC1Busy(f, false);
    assert.deepEqual(saved.files, before.files);
    assert.deepEqual(saved.workingSourceSelection, before.workingSourceSelection);
    assert.deepEqual(saved.assetBaseline, before.assetBaseline);
    assert.deepEqual(saved.pendingFiles, before.pendingFiles);
  });
}

// ===== Asset Include/Exclude controls (approved criteria 8-23) =====

async function settleRendererActions(renderer) {
  for (let index = 0; index < 50; index += 1) {
    await new Promise(resolve => setImmediate(resolve));
    if (vm.runInContext('rendererActionsInFlight.size', renderer) === 0) break;
  }
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve));
}

function pendingRowNamed(fixture, name) {
  return Array.from(fixture.elements['pending-file-list'].children)
    .find(row => getElementTreeText(row).includes(name));
}

function pendingRowButtons(row) {
  const group = row?.children.find(child => child.className === 'pending-row-actions');
  return group ? { include: group.children[0], exclude: group.children[1] } : null;
}

test('Include or Exclude rows: [+] includes one row, confirms it by name and focuses [+] on the next row', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'row-include-one' });
  const row = pendingRowNamed(fixture, 'Needs_2.png');
  const { include, exclude } = pendingRowButtons(row);
  assert.equal(include.getAttribute('aria-label'), 'Include Needs_2.png');
  assert.equal(exclude.getAttribute('aria-label'), 'Exclude Needs_2.png');
  assert.equal(row.children.find(child => child.className === 'pending-state-badge').textContent, 'Include or Exclude');
  assert.equal(row.children.find(child => child.className === 'pending-file-copy').children[1].textContent,
    'Found in Illustrator. Crate isn’t sure it belongs.');

  include.click();
  await settleRendererActions(fixture.renderer);

  assert.deepEqual(fixture.calls.map(call => [call.action, call.target]), [['acceptPending', '/synthetic/Needs_2.png']]);
  assert.equal(fixture.elements['toast-message'].textContent, 'Needs_2.png included');
  assert.deepEqual(Array.from(fixture.elements['pending-file-list'].children).map(child => child.children[1].children[0].textContent),
    ['Needs_1.png', 'Needs_3.png', 'Needs_4.png']);
  assert.equal(fixture.document.activeElement, pendingRowButtons(pendingRowNamed(fixture, 'Needs_3.png')).include);
  assert.equal(fixture.elements['btn-include-all-existing'].textContent, 'Include All (3)');
  assert.equal(fixture.elements['btn-include-all-existing'].getAttribute('aria-label'), 'Include 3 assets');
  assert.equal(fixture.elements['btn-skip-all-existing'].getAttribute('aria-label'), 'Exclude 3 assets');
});

test('Include or Exclude rows: [x] excludes the last decidable row and focus moves to the Needs Review title', async () => {
  const project = createPendingBatchProject('row-exclude-last');
  project.pendingFiles = project.pendingFiles.slice(0, 3);
  project.pendingFiles[1].captureState = 'needs-save';
  project.pendingFiles[2].captureState = 'observed';
  project.pendingFiles[2].captureEvidence = { appFamily: 'illustrator' };
  const fixture = await loadPendingBatchFixture({ project });
  // Needs Save and Opened rows keep their pill and text and get no buttons.
  for (const [name, pill] of [['Needs_2.png', 'Needs Save'], ['Needs_3.png', 'Opened']]) {
    const row = pendingRowNamed(fixture, name);
    assert.equal(pendingRowButtons(row), null);
    assert.equal(row.children.some(child => child.tagName === 'BUTTON'), false);
    assert.equal(row.children.find(child => child.className === 'pending-state-badge').textContent, pill);
  }
  assert.equal(pendingRowNamed(fixture, 'Needs_3.png').children[1].children[1].textContent, 'Observed in Illustrator.');
  // Counts include only the one "Include or Exclude" row, in the singular.
  assert.equal(fixture.elements['btn-include-all-existing'].textContent, 'Include All (1)');
  assert.equal(fixture.elements['btn-skip-all-existing'].textContent, 'Exclude All (1)');
  assert.equal(fixture.elements['btn-include-all-existing'].getAttribute('aria-label'), 'Include 1 asset');
  assert.equal(fixture.elements['btn-skip-all-existing'].getAttribute('aria-label'), 'Exclude 1 asset');

  pendingRowButtons(pendingRowNamed(fixture, 'Needs_1.png')).exclude.click();
  await settleRendererActions(fixture.renderer);

  assert.deepEqual(fixture.calls.map(call => [call.action, call.target]), [['rejectPending', '/synthetic/Needs_1.png']]);
  assert.equal(fixture.elements['toast-message'].textContent, 'Needs_1.png excluded');
  assert.equal(fixture.document.activeElement, fixture.elements['pending-header']);
  assert.equal(fixture.elements['pending-header'].getAttribute('tabindex'), '-1');
  assert.equal(fixture.elements['btn-include-all-existing'].classList.contains('hidden'), true);
  assert.equal(fixture.elements['btn-skip-all-existing'].classList.contains('hidden'), true);
});

test('Include or Exclude rows without a known app read "Crate isn’t sure it belongs."', async () => {
  const project = createPendingBatchProject('row-no-app');
  project.pendingFiles = [{ ...project.pendingFiles[0], captureEvidence: {} }];
  const fixture = await loadPendingBatchFixture({ project });
  assert.equal(pendingRowNamed(fixture, 'Needs_1.png').children[1].children[1].textContent, 'Crate isn’t sure it belongs.');
});

test('a refused row decision keeps the row and its focus, and says it could not change', async () => {
  const project = createPendingBatchProject('row-refused');
  const fixture = await loadPendingBatchFixture({ project, allowedPaths: [] });
  const { exclude } = pendingRowButtons(pendingRowNamed(fixture, 'Needs_2.png'));
  exclude.click();
  await settleRendererActions(fixture.renderer);
  assert.equal(fixture.calls.length, 1);
  assert.match(fixture.elements['toast-message'].textContent, /^Crate could not exclude Needs_2\.png\./);
  assert.equal(fixture.elements['pending-file-list'].children.length, 4);
  assert.equal(fixture.document.activeElement, pendingRowButtons(pendingRowNamed(fixture, 'Needs_2.png')).exclude);
});

test('row and batch decisions share one reservation: no double submission', async () => {
  const gate = createDeferred();
  const fixture = await loadPendingBatchFixture({ id: 'row-batch-reservation', beforeAccept: () => gate.promise });
  const first = pendingRowButtons(pendingRowNamed(fixture, 'Needs_1.png')).include;
  const second = pendingRowButtons(pendingRowNamed(fixture, 'Needs_2.png')).include;
  first.click();
  await new Promise(resolve => setImmediate(resolve));
  second.click();
  assert.equal(await fixture.renderer.submitAssetReviewBatchDecision('include'), undefined);
  assert.equal(await fixture.renderer.submitPendingAssetDecision('include', fixture.project.id, '/synthetic/Needs_3.png', second), undefined);
  assert.equal(fixture.calls.length, 1);
  gate.resolve();
  await settleRendererActions(fixture.renderer);
  assert.deepEqual(fixture.calls.map(call => call.target), ['/synthetic/Needs_1.png']);
});

test('row decisions are refused for a signed-out account or a stale projection', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'row-guards' });
  const button = pendingRowButtons(pendingRowNamed(fixture, 'Needs_1.png')).include;
  vm.runInContext('accountStatus = { ...accountStatus, canUseWorkspace: false };', fixture.renderer);
  assert.equal(await fixture.renderer.submitPendingAssetDecision('include', fixture.project.id, '/synthetic/Needs_1.png', button), false);
  vm.runInContext('accountStatus = { ...accountStatus, canUseWorkspace: true }; assetReviewBatchProjection = null;', fixture.renderer);
  assert.equal(await fixture.renderer.submitPendingAssetDecision('include', fixture.project.id, '/synthetic/Needs_1.png', button), false);
  assert.equal(fixture.calls.length, 0);
});

test('Enter and Space on a row button press the button instead of selecting the row', async () => {
  const fixture = await loadPendingBatchFixture({ id: 'row-keyboard' });
  const row = pendingRowNamed(fixture, 'Needs_1.png');
  const { include } = pendingRowButtons(row);
  let prevented = 0;
  for (const key of ['Enter', ' ']) {
    row.dispatchEvent({ type: 'keydown', key, target: include, preventDefault: () => { prevented += 1; } });
  }
  assert.equal(prevented, 0);
  assert.equal(vm.runInContext('state.assetReviewSelectedKey', fixture.renderer) ?? null, null);
  row.dispatchEvent({ type: 'keydown', key: 'Enter', target: row, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
});

test('batch decisions report "N assets included/excluded", in the singular, and partial results', async () => {
  const plural = await loadPendingBatchFixture({ id: 'batch-plural' });
  assert.equal(await plural.renderer.submitAssetReviewBatchDecision('skip'), true);
  assert.equal(plural.elements['toast-message'].textContent, '4 assets excluded');

  const singleProject = createPendingBatchProject('batch-singular');
  singleProject.pendingFiles = singleProject.pendingFiles.slice(0, 1);
  const single = await loadPendingBatchFixture({ project: singleProject });
  assert.equal(await single.renderer.submitAssetReviewBatchDecision('include'), true);
  assert.equal(single.elements['toast-message'].textContent, '1 asset included');

  const partialProject = createPendingBatchProject('batch-partial');
  const partial = await loadPendingBatchFixture({ project: partialProject, allowedPaths: partialProject.pendingFiles.slice(0, 3).map(file => file.path) });
  assert.equal(await partial.renderer.submitAssetReviewBatchDecision('include'), true);
  assert.equal(partial.elements['toast-message'].textContent, '3 assets included; 1 left unchanged');
});

test('Included asset [x] confirms by name and focus moves to the same row\'s new [+]', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const added = {
    name: 'Texture.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', protectedSource: false,
    excluded: false, visualIdentity: 'texture-identity', visualRevision: 'texture-revision',
  };
  const project = {
    id: 'asset-row-toggle', name: 'Asset row toggle', type: 'branding', status: 'watching',
    files: [added], pendingFiles: [], excludedAssetKeys: [], assetBaseline: { status: 'included', decision: 'include' },
  };
  let current = cloneTestValue(project);
  const renderer = loadRendererHelpers(document, { crate: {
    removeFile: async () => {
      const wasExcluded = current.files[0].excluded === true;
      current = { ...current, files: [{ ...current.files[0], excluded: !wasExcluded }] };
    },
    getProjects: async () => [cloneTestValue(current)],
    getAssetWorkspace: async () => ({ projectId: project.id, files: cloneTestValue(current.files), pendingFiles: [] }),
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  renderer.renderAssetWorkspace(project, {}, project.files);
  const before = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
  assert.equal(before.getAttribute('aria-label'), 'Exclude Texture.png');
  before.click();
  await settleRendererActions(renderer);

  assert.equal(elements['toast-message'].textContent, 'Texture.png excluded');
  const after = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
  assert.equal(after.dataset.rowAction, 'include');
  assert.equal(after.getAttribute('aria-label'), 'Include Texture.png');
  assert.equal(document.activeElement, after);

  after.click();
  await settleRendererActions(renderer);
  assert.equal(elements['toast-message'].textContent, 'Texture.png included');
  assert.equal(document.activeElement.dataset.rowAction, 'exclude');
});

test('working files read Included and offer Include and Exclude text buttons', () => {
  const renderer = loadRendererHelpers();
  assert.equal(renderer.getWorkingSourceStatus({ sourceSelection: 'selected' }).label, 'Included');
  assert.equal(renderer.getWorkingSourceStatus({ sourceSelection: 'excluded' }).label, 'Excluded');
  assert.equal(renderer.getWorkingSourceStatus({ sourceSelection: 'selected', verificationRequired: true, verificationStatus: 'pending' }).label, 'Verifying…');
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.doesNotMatch(source, /label: 'Selected'/);
  assert.doesNotMatch(source, /'Add All'|'Skip All'|Skip All Existing|'Existing assets skipped'/);
});

test('[+] and [x] are always-visible 22px boxes in a 28px native button with no hover reveal', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const rule = selector => {
    const match = css.match(new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `missing rule ${selector}`);
    return match[1];
  };
  const button = rule('.row-icon-button');
  assert.match(button, /width:\s*28px/); assert.match(button, /height:\s*28px/); assert.match(button, /opacity:\s*1/);
  const box = rule('.row-icon-box');
  assert.match(box, /width:\s*22px/); assert.match(box, /height:\s*22px/); assert.match(box, /border-radius:\s*5px/);
  assert.match(box, /border:\s*1px solid var\(--gray-200\)/);
  const focus = rule('.row-icon-button:focus-visible .row-icon-box');
  assert.match(focus, /outline:\s*2px solid var\(--black\)/); assert.match(focus, /outline-offset:\s*2px/);
  assert.match(rule('.pending-row-actions'), /gap:\s*2px/);
  // No rule anywhere hides or fades the controls until hover.
  for (const source of [css, html]) {
    assert.doesNotMatch(source, /:hover\s+\.app-file-remove/);
    for (const match of source.matchAll(/([^{}]*(?:row-icon|app-file-remove)[^{}]*)\{([^{}]*)\}/g)) {
      assert.doesNotMatch(match[2], /opacity:\s*0(?:\.\d+)?\s*;|visibility:\s*hidden|display:\s*none/, match[1]);
    }
  }
});

test('a file excluded from Needs Review shows as Excluded with one [+], counts only as Excluded, and Include goes through accept', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const working = { name: 'Working.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source', protectedSource: true,
    visualIdentity: 'working-identity', visualRevision: 'working-revision' };
  const remembered = { name: 'Texture.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', protectedSource: false,
    sourceRecoveryAllowed: false, included: false, excluded: true, excludedPending: true, visualIdentity: 'remembered-identity', visualRevision: null };
  const project = { id: 'remembered-exclusion', name: 'Remembered', type: 'branding', status: 'watching',
    files: [{ name: 'Working.ai', path: '/synthetic/Working.ai', ext: '.ai', projectRole: 'source' }], pendingFiles: [],
    excludedAssetKeys: ['/synthetic/Texture.png'], assetBaseline: { status: 'included', decision: 'include' } };
  let accepted = false;
  const calls = [];
  const counts = () => ({ includedAssets: accepted ? 1 : 0, selectedWorkingSources: 1, excludedWorkingSources: 0, invalidWorkingSources: 0, excludedAssets: 0 });
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [cloneTestValue(project)],
    getAssetWorkspace: async projectId => ({
      projectId,
      files: accepted ? [working, { ...remembered, included: true, excluded: false, excludedPending: undefined }] : [working],
      pendingFiles: [],
      excludedPendingFiles: accepted ? [] : [remembered],
      semanticCounts: counts(),
    }),
    acceptPending: async (...args) => { calls.push(args); accepted = true; return { files: [], pendingFiles: [] }; },
    removeFile: async () => { assert.fail('a remembered exclusion is included through accept, never remove-file'); },
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id; state.assetReviewOpen = true;', renderer);
  await renderer.renderFiles();

  assert.equal(elements['filter-count-excluded'].textContent, '1');
  assert.equal(elements['filter-count-added'].textContent, '0');
  assert.equal(elements['filter-count-missing'].textContent, '0');
  assert.equal(elements['asset-review-footer-summary'].textContent, '0 assets included · 1 Working File included');
  assert.match(elements['working-source-summary'].textContent, /^1 included local working file\(s\) · 0 excluded local working file\(s\)/);
  const list = elements['added-assets-list'];
  assert.ok(list.__assetReviewVirtualState, 'remembered rows use the virtualized Added list');
  const row = list.children.find(child => getElementTreeText(child).includes('Texture.png'));
  assert.ok(row.className.includes('is-excluded'));
  const buttons = row.children.filter(child => child.tagName === 'BUTTON');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].dataset.rowAction, 'include');
  assert.equal(buttons[0].getAttribute('aria-label'), 'Include Texture.png');
  assert.equal(buttons[0].title, undefined);

  buttons[0].click();
  await settleRendererActions(renderer);
  assert.deepEqual(calls, [[project.id, 'remembered-identity']]);
  assert.equal(elements['toast-message'].textContent, 'Texture.png included');
  assert.equal(elements['filter-count-excluded'].textContent, '0');
  assert.equal(elements['filter-count-added'].textContent, '1');
  assert.equal(document.activeElement.dataset.rowAction, 'exclude', 'focus moves to the same row\'s new [x]');
});

test('every changed message is exact: Existing batch toasts, batch reasons, and row failure messages that re-enable their button', async () => {
  // Existing assets batch: "Existing assets excluded" / "Existing assets included" through the cohort IPC.
  {
    const { document, elements } = createInteractiveRendererDom();
    const existing = { name: 'Existing.png', path: '/synthetic/Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' };
    const project = { id: 'existing-toasts', files: [{ name: 'Workspace.ai', path: '/synthetic/Workspace.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' }, existing],
      pendingFiles: [], excludedAssetKeys: [], assetBaseline: { status: 'included', decision: 'include' } };
    let current = cloneTestValue(project);
    const decisions = [];
    const renderer = loadRendererHelpers(document, { crate: {
      setExistingAssetsDecision: async (projectId, decision) => {
        decisions.push(decision);
        current = { ...current, excludedAssetKeys: decision === 'skip' ? [existing.path] : [],
          assetBaseline: decision === 'skip' ? { status: 'skipped', decision: 'skip' } : { status: 'included', decision: 'include' } };
        return { success: true, project: current };
      },
      getProjects: async () => [cloneTestValue(current)],
    } });
    renderer.testProject = project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
    await renderer.ensureProjectAssetWorkspace(project);
    assert.equal(elements['btn-skip-all-existing'].textContent, 'Exclude All Existing');
    assert.equal(elements['btn-skip-all-existing'].getAttribute('aria-label'), 'Exclude all existing assets');
    assert.equal(await renderer.submitExistingAssetsBatchDecision('skip'), true);
    assert.equal(elements['toast-message'].textContent, 'Existing assets excluded');
    vm.runInContext('state.projects = [' + JSON.stringify(current) + '];', renderer);
    await renderer.ensureProjectAssetWorkspace(vm.runInContext('state.projects[0]', renderer));
    assert.equal(await renderer.submitExistingAssetsBatchDecision('include'), true);
    assert.equal(elements['toast-message'].textContent, 'Existing assets included');
    assert.deepEqual(decisions, ['skip', 'include']);
  }

  // Batch reasons, full text.
  {
    const mixed = createPendingBatchProject('reason-mixed');
    mixed.pendingFiles[3].captureState = 'observed';
    const f = await loadPendingBatchFixture({ project: mixed });
    assert.equal(f.elements['asset-review-batch-reason'].textContent,
      'Include All and Exclude All apply only to eligible review items. Other items stay unchanged.');
    // With a Needs Save row, the Needs Save alert explains it, so the line names the rows the buttons act on.
    const mixedSave = createPendingBatchProject('reason-mixed-save');
    mixedSave.pendingFiles[3].captureState = 'needs-save';
    const s = await loadPendingBatchFixture({ project: mixedSave });
    assert.equal(s.elements['asset-review-batch-reason'].textContent,
      'Include All and Exclude All apply only to rows marked Include or Exclude.');
    const unidentified = createPendingBatchProject('reason-unidentified');
    unidentified.pendingFiles = [{ name: 'Unidentified.png', captureState: 'pending' }];
    const g = await loadPendingBatchFixture({ project: unidentified });
    assert.equal(g.elements['asset-review-batch-reason'].textContent,
      'Crate cannot identify which files to update. Include All and Exclude All are unavailable.');
  }

  // A row decision that throws: exact message; the row stays and its buttons are usable again.
  {
    const f = await loadPendingBatchFixture({ id: 'row-throws' });
    f.renderer.window.crate.rejectPending = async () => { throw new Error('synthetic reject failure'); };
    const row = pendingRowNamed(f, 'Needs_1.png');
    pendingRowButtons(row).exclude.click();
    await settleRendererActions(f.renderer);
    assert.equal(f.elements['toast-message'].textContent, 'Crate could not exclude Needs_1.png. Try again.');
    const again = pendingRowButtons(pendingRowNamed(f, 'Needs_1.png'));
    assert.equal(again.exclude.disabled, false);
    assert.equal(again.include.disabled, false);
    assert.equal(vm.runInContext('rendererActionsInFlight.size', f.renderer), 0);
  }

  // Asset row [x]: an unconfirmed toggle and a thrown toggle, each re-enabling the button.
  for (const mode of ['unconfirmed', 'throws']) {
    const { document, elements } = createInteractiveRendererDom();
    const added = { name: 'Texture.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', protectedSource: false,
      excluded: false, visualIdentity: 'texture-identity', visualRevision: 'texture-revision' };
    const project = { id: `asset-row-${mode}`, name: 'Asset row', type: 'branding', status: 'watching', files: [added], pendingFiles: [],
      excludedAssetKeys: [], assetBaseline: { status: 'included', decision: 'include' } };
    const renderer = loadRendererHelpers(document, { crate: {
      removeFile: async () => { if (mode === 'throws') throw new Error('synthetic toggle failure'); },
      getProjects: async () => [cloneTestValue(project)],
      getAssetWorkspace: async () => ({ projectId: project.id, files: [added], pendingFiles: [] }),
    } });
    renderer.testProject = project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
    renderer.renderAssetWorkspace(project, {}, project.files);
    const button = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
    button.click();
    await settleRendererActions(renderer);
    assert.equal(elements['toast-message'].textContent, mode === 'throws'
      ? 'Crate could not exclude that asset. Try again.'
      : 'Crate could not confirm that change. Review the asset list.');
    const current = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
    assert.equal(current.disabled, false);
  }

  // Remembered exclusion [+]: accept refused, exact message, still Excluded with a usable [+].
  {
    const { document, elements } = createInteractiveRendererDom();
    const remembered = { name: 'Texture.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', protectedSource: false,
      included: false, excluded: true, excludedPending: true, visualIdentity: 'remembered-identity', visualRevision: null };
    const project = { id: 'remembered-refused', name: 'Remembered', type: 'branding', status: 'watching', files: [], pendingFiles: [],
      excludedAssetKeys: ['/synthetic/Texture.png'], assetBaseline: { status: 'included', decision: 'include' } };
    const renderer = loadRendererHelpers(document, { crate: {
      getProjects: async () => [cloneTestValue(project)],
      getAssetWorkspace: async projectId => ({ projectId, files: [], pendingFiles: [], excludedPendingFiles: [remembered] }),
      acceptPending: async () => null,
    } });
    renderer.testProject = project;
    vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id; state.assetReviewOpen = true;', renderer);
    await renderer.renderFiles();
    elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON').click();
    await settleRendererActions(renderer);
    assert.equal(elements['toast-message'].textContent, 'Crate could not include Texture.png. Try again.');
    const plus = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
    assert.deepEqual([plus.dataset.rowAction, plus.disabled], ['include', false]);
  }
});

test('a row action never takes focus back from a control the person moved to while it was running', async () => {
  // Pending row [+]: held accept; the person moves to Search; focus stays there.
  const gate = createDeferred();
  const fixture = await loadPendingBatchFixture({ id: 'row-focus-moved', beforeAccept: () => gate.promise });
  const include = pendingRowButtons(pendingRowNamed(fixture, 'Needs_2.png')).include;
  include.focus();
  include.click();
  await new Promise(resolve => setImmediate(resolve));
  const search = fixture.elements['asset-review-search'];
  search.focus();
  gate.resolve();
  await settleRendererActions(fixture.renderer);
  assert.equal(fixture.elements['toast-message'].textContent, 'Needs_2.png included');
  assert.equal(fixture.document.activeElement, search, 'focus stays on Search');

  // Included asset [x]: held toggle; the person moves to Search; focus stays there.
  const { document, elements } = createInteractiveRendererDom();
  const added = { name: 'Texture.png', ext: '.png', assetOrigin: 'added', projectRole: 'asset', protectedSource: false,
    excluded: false, visualIdentity: 'texture-identity', visualRevision: 'texture-revision' };
  const project = { id: 'asset-focus-moved', name: 'Asset row', type: 'branding', status: 'watching', files: [added], pendingFiles: [],
    excludedAssetKeys: [], assetBaseline: { status: 'included', decision: 'include' } };
  let current = cloneTestValue(project);
  const toggle = createDeferred();
  const renderer = loadRendererHelpers(document, { crate: {
    removeFile: async () => { await toggle.promise; current = { ...current, files: [{ ...current.files[0], excluded: true }] }; },
    getProjects: async () => [cloneTestValue(current)],
    getAssetWorkspace: async () => ({ projectId: project.id, files: cloneTestValue(current.files), pendingFiles: [] }),
  } });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]; state.selectedProjectId = testProject.id;', renderer);
  renderer.renderAssetWorkspace(project, {}, project.files);
  const exclude = elements['added-assets-list'].children[0].children.find(child => child.tagName === 'BUTTON');
  exclude.focus();
  exclude.click();
  await new Promise(resolve => setImmediate(resolve));
  elements['asset-review-search'].focus();
  toggle.resolve();
  await settleRendererActions(renderer);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['toast-message'].textContent, 'Texture.png excluded');
  assert.equal(document.activeElement, elements['asset-review-search'], 'focus stays on Search');

  // Control: when focus was simply lost, it still moves to the next row's same button.
  const lost = await loadPendingBatchFixture({ id: 'row-focus-lost' });
  pendingRowButtons(pendingRowNamed(lost, 'Needs_2.png')).include.click();
  await settleRendererActions(lost.renderer);
  assert.equal(lost.document.activeElement, pendingRowButtons(pendingRowNamed(lost, 'Needs_3.png')).include);
});

test('Package Review font rows say Exclude for the package decision, and an excluded font reads Excluded', async () => {
  const { document } = createInteractiveRendererDom();
  // The shared element stub predates Element.append and childElementCount, which font rows use.
  const createElement = document.createElement;
  document.createElement = tagName => {
    const element = createElement(tagName);
    element.append = (...nodes) => nodes.forEach(node => element.appendChild(node));
    Object.defineProperty(element, 'childElementCount', { get: () => element.children.length });
    return element;
  };
  const choices = [];
  const renderer = loadRendererHelpers(document, { crate: {
    setFontRowChoice: async (...args) => { choices.push(args); return { success: true }; },
  } });
  vm.runInContext(`
    state.selectedProjectId = 'font-project';
    canRefreshPackageReviewFrom = () => true;
    showPackageModal = async options => { globalThis.lastPackageModal = options; return true; };
  `, renderer);
  const base = { key: 'a'.repeat(32), fileName: 'Poppins-Regular.ttf', label: 'Poppins Regular', faces: [], origin: 'added-file' };
  const buttons = item => {
    const found = [];
    const walk = node => { for (const child of node.children || []) { if (child.tagName === 'BUTTON') found.push(child); walk(child); } };
    walk(item);
    return found;
  };
  const status = item => item.children[0].children[1].textContent;

  const included = renderer.createPackageReviewFontRow({ ...base, outcome: 'included', canRemove: true, canInclude: false }, 'font-project');
  const [exclude] = buttons(included);
  assert.equal(exclude.textContent, 'Exclude');
  assert.equal(exclude.getAttribute('aria-label'), 'Exclude Poppins-Regular.ttf');
  assert.equal(buttons(included).some(button => /Remove/.test(button.textContent + button.getAttribute('aria-label'))), false);
  exclude.click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(choices, [['font-project', base.key, 'remove']], 'the internal choice is unchanged');
  assert.equal(vm.runInContext('globalThis.lastPackageModal.successMessage', renderer), 'Font excluded.');

  for (const reason of ['removed', 'asset-excluded']) {
    const excluded = renderer.createPackageReviewFontRow({ ...base, outcome: 'not-included', reason, reasonText: 'x', canRemove: false, canInclude: true }, 'font-project');
    assert.equal(status(excluded), 'Excluded', reason);
    assert.deepEqual(buttons(excluded).map(button => [button.textContent, button.getAttribute('aria-label')]), [['Include', 'Include Poppins-Regular.ttf']]);
  }
  const found = renderer.createPackageReviewFontRow({ ...base, outcome: 'not-included', reason: 'found', canRemove: true, canInclude: true }, 'font-project');
  assert.equal(status(found), 'Not included', 'a found-only font keeps its existing status');
});

test('Figma source rows show Ready only for a complete read, in both projection paths', () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'figma-scan-status-rows',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'PRIVATE_A' }, { key: 'PRIVATE_B' }, { key: 'PRIVATE_C' }, { key: 'PRIVATE_D' }, { key: 'PRIVATE_E' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, { crate: {} });
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Ready File', figmaSourceIdentity: 'opaque-a', figmaScanStatus: 'ready' },
      { displayName: 'Partial File', figmaSourceIdentity: 'opaque-b', figmaScanStatus: 'incomplete' },
      { displayName: 'Huge File', figmaSourceIdentity: 'opaque-c', figmaScanStatus: 'blocked' },
      { displayName: 'Waiting File', figmaSourceIdentity: 'opaque-d', figmaScanStatus: 'pending' },
      { displayName: 'Busy File', figmaSourceIdentity: 'opaque-e', figmaScanStatus: 'scanning' },
    ],
  }, [{
    // A materialized asset row creates the source row through the first loop.
    name: 'Huge_Asset.png', ext: '.png', appFamily: 'figma', sourceName: 'Huge File',
    figmaSourceIdentity: 'opaque-c', projectRole: 'asset', assetOrigin: 'added',
    visualIdentity: 'figma-asset-c', visualRevision: 'figma-c-r1',
  }]);

  const rows = [...elements['project-file-list'].children];
  const badgeFor = name => {
    const row = rows.find(item => getElementTreeText(item).includes(name));
    assert.ok(row, `${name} row is rendered`);
    const text = getElementTreeText(row);
    return ['Ready', 'Incomplete', 'Blocked', 'Not scanned', 'Scanning'].filter(label => text.includes(label));
  };
  assert.deepEqual(badgeFor('Ready File'), ['Ready']);
  assert.deepEqual(badgeFor('Partial File'), ['Incomplete']);
  assert.deepEqual(badgeFor('Huge File'), ['Blocked']);
  assert.deepEqual(badgeFor('Waiting File'), ['Not scanned']);
  assert.deepEqual(badgeFor('Busy File'), ['Scanning']);
  assert.equal(rows.every(row => !String(row.dataset.renderKey).includes('PRIVATE_')), true);
});

test('Figma status line adds counts-only size facts and image results', () => {
  const elements = { 'figma-scan-status': createElementStub() };
  const renderer = loadRendererHelpers(createDocumentStub(elements));
  renderer.updateFigmaScanStatus({
    filesFound: 2,
    assetsFound: 0,
    errors: [],
    warning: 'This Figma file is too large for Crate to read right now. No Figma assets from this file will be captured in this scan.',
    candidateDiagnostics: {
      candidateCount: 2,
      parsedScopeCounts: { withPageOrNode: 0, withoutPageOrNode: 2 },
      metadataStatusCounts: { success: 2 },
      fileFetchStatusCounts: { failed: 1, success: 1 },
      fileFetchFailureReasonCounts: { 'response-too-large': 1 },
      fileFetchSizeLimitSourceCounts: { read: 1 },
      fileFetchDeclaredSizeCounts: {},
      fileFetchCompressionCounts: { uncompressed: 1 },
      assetFetchStatusCounts: { failed: 1 },
      assetFetchFailureReasonCounts: { timeout: 1 },
    },
    timestamp: Date.UTC(2026, 11, 1, 12, 0, 0),
  });
  const text = elements['figma-scan-status'].textContent;
  assert.match(text, /too large for Crate to read/);
  assert.match(text, /file reasons response-too-large 1/);
  assert.match(text, /size limit on declared length 0\/bytes read 1/);
  assert.match(text, /compressed 0\/uncompressed 1/);
  assert.match(text, /images ok 0\/failed 1/);
  assert.match(text, /image reasons timeout 1/);
  assert.equal(/declared size/.test(text), false, 'no declared length, no bucket');
});

test('a warning that mentions Crate is not mistaken for a rate limit', () => {
  const renderer = loadRendererHelpers();
  assert.equal(renderer.getFigmaFailureCategoryFromWarning('This Figma file is too large for Crate to read right now.'), 'too-large');
  assert.equal(renderer.getFigmaFailureCategoryFromWarning('Crate could not read this Figma file.'), null);
  assert.equal(renderer.getFigmaFailureCategoryFromWarning('Figma is temporarily rate limiting this scan.'), 'rate-limited');
  assert.equal(renderer.getFigmaFailureCategoryFromWarning('Figma rate limit reached (429).'), 'rate-limited');
});

// ---------- PR-5 "Faster linking and loading feedback" ----------

test('PR-5: Start Watching with a Figma link shows an active "Checking Figma link…" state, then restores', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedCreate = createDeferred();
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async () => delayedCreate.promise,
      getProjects: async () => [],
    },
  });
  renderer.setupEventListeners();
  vm.runInContext('state.figmaSectionExpanded = true', renderer);
  document.getElementById('input-project-name').value = 'Linked project';
  document.getElementById('input-figma-url').value = 'https://www.figma.com/design/ABC123/File?node-id=2-1';
  const button = document.getElementById('btn-create-project');

  const creating = renderer.createProject();
  await Promise.resolve();
  assert.equal(button.textContent, 'Checking Figma link…');
  assert.equal(button.classList.contains('is-figma-checking'), true, 'active style, not the disabled grey');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.disabled, true, 'still guarded against a second click');

  delayedCreate.resolve({ error: 'figma_slow_response' });
  await creating;
  assert.equal(button.classList.contains('is-figma-checking'), false);
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(button.textContent, '▶ Start Watching');
  assert.equal(document.getElementById('figma-section-error').textContent, 'Figma is slow to answer for this file. Try again in a moment.');
});

test('PR-5: Start Watching without a Figma link keeps "Starting…" without the Figma state', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedCreate = createDeferred();
  const renderer = loadRendererHelpers(document, {
    crate: {
      createProject: async () => delayedCreate.promise,
      getProjects: async () => [],
    },
  });
  renderer.setupEventListeners();
  document.getElementById('input-project-name').value = 'Local project';
  const creating = renderer.createProject();
  await Promise.resolve();
  assert.equal(document.getElementById('btn-create-project').textContent, 'Starting…');
  assert.equal(document.getElementById('btn-create-project').classList.contains('is-figma-checking'), false);
  delayedCreate.resolve({ error: 'max_projects_reached' });
  await creating;
});

test('PR-5: Edit Figma Link Save is busy while the link is checked, and a slow Figma is explained', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const delayedSave = createDeferred();
  let calls = 0;
  const project = {
    id: 'project-busy-save', name: 'Busy Save', status: 'watching', files: [], pendingFiles: [],
    figmaScopeMode: 'current-page', figmaTrackedFiles: [], figmaSession: { trackedFiles: [] },
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      setProjectFigmaLink: async () => { calls += 1; return delayedSave.promise; },
      getProjects: async () => [],
    },
  });
  renderer.testProject = project;
  vm.runInContext('state.projects = [testProject]', renderer);
  const save = document.getElementById('btn-edit-figma-save');
  save.textContent = 'Save';
  renderer.openEditFigmaLinkModal(project.id);
  document.getElementById('edit-figma-url').value = 'https://www.figma.com/design/ABC123/File?node-id=2-1';

  const saving = renderer.saveEditFigmaLinkModal();
  await Promise.resolve();
  assert.equal(save.textContent, 'Checking Figma link…');
  assert.equal(save.getAttribute('aria-busy'), 'true');
  assert.equal(save.disabled, true);
  assert.equal(save.classList.contains('is-figma-checking'), true);
  // A second press while busy sends nothing.
  await renderer.saveEditFigmaLinkModal();
  assert.equal(calls, 1);

  delayedSave.resolve({ success: false, error: 'figma_slow_response' });
  await saving;
  assert.equal(save.textContent, 'Save');
  assert.equal(save.getAttribute('aria-busy'), 'false');
  assert.equal(save.disabled, false);
  assert.equal(save.classList.contains('is-figma-checking'), false);
  assert.equal(document.getElementById('edit-figma-error').textContent, 'Figma is slow to answer for this file. Try again in a moment.');
});

test('PR-5: Figma scan progress row text and in-place updates', () => {
  const { document } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  const now = Date.UTC(2026, 11, 2, 16, 0, 0);
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'reading' }, now), 'Reading Figma file…');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'importing', current: 339, total: 3400 }, now),
    `Importing ${(340).toLocaleString()} of ${(3400).toLocaleString()}`);
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'importing', current: 0, total: null }, now), 'Importing Figma assets…');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'links', current: 1 }, now), 'Getting links for 1 image reference…');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'exporting', current: 9999, total: 10000 }, now),
    `Waiting for exports · ${(9999).toLocaleString()}/${(10000).toLocaleString()} fetched`);
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'exporting', current: 0, total: null }, now), 'Waiting for exports…');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'transferring', current: 0, total: 3 }, now), 'Retrieved 0 of 3 files');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'transferring', current: 1, total: 1 }, now), 'Retrieved 1 of 1 file');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'transferring', current: 4, total: 3 }, now), 'Getting Figma files…');
  const retryAt = now + 5 * 60 * 1000;
  const waiting = renderer.getFigmaScanProgressText({ phase: 'waiting', retryAt }, now);
  assert.equal(waiting, `Waiting for Figma until ${new Date(retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'waiting', retryAt: now - 1 }, now), '', 'a passed wait shows nothing');
  assert.equal(renderer.getFigmaScanProgressText({ phase: 'idle' }, now), '');

  const line = createElementStub('div');
  line.className = 'figma-scan-progress';
  line.setAttribute('data-project-id', 'project-progress');
  const otherLine = createElementStub('div');
  otherLine.setAttribute('data-project-id', 'other-project');
  otherLine.textContent = 'unchanged';
  const originalQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => (selector === '.figma-scan-progress' ? [line, otherLine] : originalQuery(selector));
  renderer.applyFigmaScanProgress({ projectId: 'project-progress', phase: 'importing', current: 1, total: 3, retryAt: null, timestamp: now });
  assert.equal(line.textContent, 'Importing 2 of 3');
  assert.equal(otherLine.textContent, 'unchanged');
  renderer.applyFigmaScanProgress({ projectId: 'project-progress', phase: 'idle', current: null, total: null, retryAt: null, timestamp: now });
  assert.equal(line.textContent, '');
  assert.equal(vm.runInContext("Object.prototype.hasOwnProperty.call(state.figmaScanProgress, 'project-progress')", renderer), false);
  renderer.applyFigmaScanProgress({ projectId: 'project-progress', phase: 'unexpected' });
  assert.equal(line.textContent, '');
});

test('PR-5: the preload exposes figma:scan-progress and the busy style replaces the disabled grey', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.match(preload, /onFigmaScanProgress: \(callback\) => \{\s*ipcRenderer\.on\('figma:scan-progress'/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  assert.match(css, /\.app-btn\.is-figma-checking:disabled,[\s\S]*?background: var\(--black\);[\s\S]*?cursor: progress;/);
  assert.match(css, /\.app-btn\.is-figma-checking::before,[\s\S]*?animation: figma-check-spin/);
});

// ---------- PR-5 fix round 1 ----------

test('PR-5 fix: creation waits 60 s with a Figma link and 30 s without (D-timeout)', async () => {
  for (const [figmaUrl, expectedDelay] of [['https://www.figma.com/design/ABC123/File?node-id=2-1', 60000], [null, 30000]]) {
    const { document } = createInteractiveRendererDom();
    const timers = [];
    const delayed = createDeferred();
    const renderer = loadRendererHelpers(document, {
      crate: { createProject: async () => delayed.promise, getProjects: async () => [] },
    }, {
      setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
      clearTimeout: () => {},
    });
    renderer.setupEventListeners();
    document.getElementById('input-project-name').value = 'Boundary';
    if (figmaUrl) {
      vm.runInContext('state.figmaSectionExpanded = true', renderer);
      document.getElementById('input-figma-url').value = figmaUrl;
    }
    const creating = renderer.createProject();
    await Promise.resolve();
    assert.ok(timers.some(timer => timer.delay === expectedDelay), `watchdog ${expectedDelay} ms`);
    assert.equal(timers.some(timer => timer.delay === (expectedDelay === 60000 ? 30000 : 60000)), false);
    delayed.resolve({ error: 'max_projects_reached' });
    await creating;
  }
});

test('PR-5 fix: a reopened Edit Figma Link never shows an earlier Save as busy (D-save)', async () => {
  const { document } = createInteractiveRendererDom();
  const firstSave = createDeferred();
  const calls = [];
  const projects = ['project-a', 'project-b'].map(id => ({
    id, name: id, status: 'watching', files: [], pendingFiles: [],
    figmaScopeMode: 'current-page', figmaTrackedFiles: [], figmaSession: { trackedFiles: [] },
  }));
  const renderer = loadRendererHelpers(document, {
    crate: {
      setProjectFigmaLink: async (projectId) => {
        calls.push(projectId);
        return calls.length === 1 ? firstSave.promise : { success: false, error: 'figma_file_unavailable' };
      },
      getProjects: async () => projects,
    },
  });
  renderer.testProjects = projects;
  vm.runInContext('state.projects = testProjects', renderer);
  const save = document.getElementById('btn-edit-figma-save');
  save.textContent = 'Save';
  renderer.openEditFigmaLinkModal('project-a');
  document.getElementById('edit-figma-url').value = 'https://www.figma.com/design/ABC123/File?node-id=2-1';
  const pending = renderer.saveEditFigmaLinkModal();
  await Promise.resolve();
  assert.equal(save.getAttribute('aria-busy'), 'true');
  // Close while the check runs, then open the modal for another project.
  renderer.closeEditFigmaLinkModal();
  renderer.openEditFigmaLinkModal('project-b');
  assert.equal(save.getAttribute('aria-busy'), 'false', 'the reopened modal starts clean');
  assert.equal(save.disabled, false);
  assert.equal(save.textContent, 'Save');
  document.getElementById('edit-figma-url').value = 'https://www.figma.com/design/DEF456/File?node-id=2-1';
  await renderer.saveEditFigmaLinkModal();
  assert.deepEqual(calls, ['project-a', 'project-b'], 'the new opening can save at once');
  assert.equal(save.getAttribute('aria-busy'), 'false');
  // The old request ending later does not touch the current opening.
  firstSave.resolve({ success: false, error: 'figma_slow_response' });
  await pending;
  assert.equal(save.getAttribute('aria-busy'), 'false');
  assert.equal(save.textContent, 'Save');
});

test('Figma progress expires a cooldown without redraw and ignores replaced waits', () => {
  const { document } = createInteractiveRendererDom();
  let now = 1000;
  const timers = new Map();
  const renderer = loadRendererHelpers(document, { crate: {} }, {
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const lines = [createElementStub('div'), createElementStub('div')];
  for (const line of lines) line.setAttribute('data-project-id', 'p');
  document.querySelectorAll = selector => selector === '.figma-scan-progress' ? lines : [];
  const wait = retryAt => renderer.applyFigmaScanProgress({ projectId: 'p', phase: 'waiting', retryAt });
  wait(3000);
  const first = [...timers].find(([, ms]) => ms === 2000)?.[0];
  assert.equal(typeof first, 'function');
  wait(5000);
  assert.equal(timers.has(first), false);
  now = 3000;
  first();
  for (const line of lines) assert.match(line.textContent, /Waiting for Figma/);
  const expire = [...timers].find(([, ms]) => ms === 4000)?.[0];
  now = 5000;
  expire();
  for (const line of lines) assert.equal(line.textContent, '');
  wait(6000);
  const late = [...timers].find(([, ms]) => ms === 1000)?.[0];
  renderer.applyFigmaScanProgress({ projectId: 'p', phase: 'reading' });
  assert.equal(timers.has(late), false);
  now = 6000;
  late();
  for (const line of lines) assert.equal(line.textContent, 'Reading Figma file…');

  const maxDelay = 2 ** 31 - 1;
  wait(now + maxDelay + 500);
  const firstLeg = [...timers].find(([, ms]) => ms === maxDelay)?.[0];
  now += maxDelay;
  firstLeg();
  for (const line of lines) assert.match(line.textContent, /Waiting for Figma/);
  const lastLeg = [...timers].find(([, ms]) => ms === 500)?.[0];
  renderer.clearFigmaScanProgressRow('p');
  assert.ok(lastLeg && !timers.has(lastLeg), 'account cleanup cancels the remaining wait');
});

test('PR-5 fix: the progress line clears on scan end and account change, and a multi-day wait shows its date', () => {
  const { document } = createInteractiveRendererDom();
  const renderer = loadRendererHelpers(document, { crate: {} });
  const now = new Date(2026, 11, 2, 16, 0, 0).getTime();
  const later = now + 3 * 24 * 60 * 60 * 1000;
  const text = renderer.getFigmaScanProgressText({ phase: 'waiting', retryAt: later }, now);
  assert.equal(text, `Waiting for Figma until ${new Date(later).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
  assert.notEqual(text, `Waiting for Figma until ${new Date(later).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);

  const line = createElementStub('div');
  line.setAttribute('data-project-id', 'p1');
  const originalQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => (selector === '.figma-scan-progress' ? [line] : originalQuery(selector));
  renderer.applyFigmaScanProgress({ projectId: 'p1', phase: 'reading', current: null, total: null, retryAt: null, timestamp: now });
  assert.equal(line.textContent, 'Reading Figma file\u2026');
  renderer.clearFigmaScanProgressRow('p1', { keepWaiting: true });
  assert.equal(line.textContent, '', 'a finished scan clears its reading line at once');
  renderer.applyFigmaScanProgress({ projectId: 'p1', phase: 'waiting', current: null, total: null, retryAt: Date.now() + 60_000, timestamp: now });
  renderer.clearFigmaScanProgressRow('p1', { keepWaiting: true });
  assert.notEqual(line.textContent, '', 'a wait for Figma survives the scan-complete message');
  renderer.clearFigmaScanProgressRow('p1');
  assert.equal(line.textContent, '');
});

// PR #385 (run 348, P4): the approved route-A notice main puts on a review
// (review.message) is drawn independently of a transient confirmation such
// as the layout change line, on a review that can package.
test('UN-04 a refreshed review keeps its required notice beside a layout confirmation, with Package enabled', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const notice = '3 Figma assets didn’t finish importing and won’t be packaged. They’re still in your project. Reconnect the same Figma file to finish.';
  const layoutLine = 'Package organization changed. Review the updated destinations before packaging.';
  const project = {
    id: 'un04-project',
    name: 'UN04 Project',
    type: 'branding',
    status: 'watching',
    files: [{ name: 'UN04_Local.png', ext: '.png' }],
  };
  const review = {
    token: '00000000-0000-4000-8000-000000000404',
    projectId: project.id,
    files: project.files,
    totalFiles: 1,
    materializable: true,
    message: notice,
    folderName: 'UN04 Project_2026-12-03',
  };
  const crateBridge = {
    preScanSession: async () => ({ success: true }),
    preparePackageReview: async () => review,
    getProjects: async () => [project],
    packageProject: async () => ({ error: 'package_failed' }),
  };
  const renderer = loadRendererHelpers(document, { crate: crateBridge });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
    state.packageOutputPath = '/private/tmp/crate-synthetic-output';
  `, renderer);
  renderer.setupEventListeners();

  // Initial display.
  assert.equal(await renderer.showPackageModal({ runPreScan: false }), true);
  assert.equal(elements['modal-package-review-message'].textContent, notice);
  // Refreshed display after a layout change: both lines, Package enabled.
  // The layout-change handler retires the shown review's token before it
  // asks for the refreshed review (renderer/app.js, refreshReview).
  vm.runInContext('state.packageReviewToken = null;', renderer);
  assert.equal(await renderer.showPackageModal({ successMessage: layoutLine, runPreScan: false }), true);
  const shown = elements['modal-package-review-message'].textContent;
  assert.ok(shown.includes(notice), 'the required notice is still shown');
  assert.ok(shown.includes(layoutLine), 'the confirmation is shown too');
  assert.equal(elements['btn-confirm-package'].disabled, false, 'Package stays enabled');
});

// PR #385 (relay 1): one Package click on a Figma-only project whose first
// import is owed continues through the import (the button keeps its
// existing "Preparing…" state) and opens Package Review with no second click.
test('OC-03 one Package click on a never-imported Figma project asks again while its import runs, then prepares once', async () => {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id: 'oc03-project',
    name: 'OC03 Project',
    type: 'branding',
    status: 'watching',
    files: [],
    // Links Figma, Figma baseline not established: its first import is owed.
    figmaTrackedFiles: [{ key: 'FA', requestedPageId: '1:1' }],
  };
  const importedProject = { ...project, files: [{ name: 'OC03 Figma.png', ext: '.png', source: 'figma-auto' }], figmaAssetBaselineEstablishedAt: 1 };
  const answers = [
    { figmaImport: { outcome: 'started', runId: 'fi-1', phase: 'R', epoch: 2 } },
    { figmaImport: { outcome: 'running', runId: 'fi-1', phase: 'D', epoch: 3 } },
    { success: true, files: importedProject.files, newCount: 1, proofHandoffToken: 'proof-oc03' },
  ];
  const preScanCalls = [];
  const prepareCalls = [];
  const toasts = [];
  let currentProject = project;
  const crateBridge = {
    preScanSession: async (id) => {
      preScanCalls.push(id);
      const answer = answers.shift();
      if (!answer.figmaImport) currentProject = importedProject;
      return answer;
    },
    preparePackageReview: async (...args) => {
      prepareCalls.push(args);
      return {
        token: '00000000-0000-4000-8000-000000000303',
        projectId: project.id,
        files: importedProject.files,
        totalFiles: 1,
        materializable: true,
        folderName: 'OC03 Project_2026-12-03',
      };
    },
    getProjects: async () => [currentProject],
    packageProject: async () => ({ error: 'package_failed' }),
  };
  const renderer = loadRendererHelpers(document, { crate: crateBridge });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);
  renderer.showToast = (message) => toasts.push(message);
  renderer.setupEventListeners();
  assert.equal(await renderer.showPackageModal(), true);
  assert.equal(preScanCalls.length, 3, 'the same click asked again while the import ran');
  assert.equal(prepareCalls.length, 1, 'prepared once, after the import');
  assert.equal(prepareCalls[0][2] ?? prepareCalls[0][1], 'proof-oc03', 'with the ordinary scan\'s proof');
  assert.equal(elements['modal-package'].classList.contains('hidden'), false, 'Package Review is open');
  assert.equal(toasts.length, 0);
});

// --- Correction 1 (F1): the Existing Assets prompt follows main ---
// Main's workspace says whether the choice can be shown (presentable) and
// carries the batch key.  These fixtures supply that presentation directly.
async function settleF1Turns(count = 30) {
  for (let index = 0; index < count; index += 1) await new Promise(resolve => setImmediate(resolve));
}

async function waitForF1(predicate, count = 300) {
  for (let index = 0; index < count && !predicate(); index += 1) await new Promise(resolve => setImmediate(resolve));
  return predicate();
}

function f1DecisionFixture({ id = 'f1-project', linked = true, presentable = false, workspaceAvailable = true } = {}) {
  const { document, elements } = createInteractiveRendererDom();
  const project = {
    id,
    name: 'F1 Synthetic',
    type: 'branding',
    status: 'watching',
    files: [
      { name: 'Working.ai', path: '/synthetic/Working.ai', ext: '.ai', assetOrigin: 'added', projectRole: 'source' },
      { name: 'Existing.png', path: '/synthetic/Existing.png', ext: '.png', assetOrigin: 'existing', projectRole: 'asset' },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    // linked: the project links Figma and has not established its Figma
    // baseline (its first import is owed or running).  Not linked: main holds
    // the choice back for another reason (provisional rows), so only the
    // renderer's gate keeps the prompt closed.
    ...(linked ? { figmaTrackedFiles: [{ status: 'tracked' }] } : {}),
    assetBaseline: { status: 'decision-required', decision: null, establishedAt: 1 },
  };
  const current = { project, presentable, workspaceAvailable, review: null, decisionResult: { success: true } };
  const calls = { workspace: 0, preScan: 0, prepare: 0, decisions: [] };
  let packageTrigger = null;
  const noOp = () => {};
  const renderer = loadRendererHelpers(document, { crate: {
    getProjects: async () => [current.project],
    getAssetWorkspace: async projectId => {
      calls.workspace += 1;
      if (!current.workspaceAvailable) return null;
      return {
        projectId,
        files: current.project.files,
        pendingFiles: [],
        // Main gives no presentation for a choice it holds back (null here,
        // so the shared fixture presentation does not apply).
        existingAssetsDecision: current.presentable ? { presentable: true, key: `f1-key:${projectId}` } : null,
      };
    },
    preScanSession: async () => { calls.preScan += 1; return null; },
    preparePackageReview: async () => { calls.prepare += 1; return current.review; },
    setExistingAssetsDecision: async (...args) => {
      calls.decisions.push(args);
      return typeof current.decisionResult === 'function' ? current.decisionResult() : current.decisionResult;
    },
    onFilesUpdated: noOp,
    onProjectUpdated: noOp,
    onPendingFilesUpdated: noOp,
    onPackageTrigger: handler => { packageTrigger = handler; },
    onFigmaAuthError: noOp,
    onFigmaScanStarted: noOp,
    onFigmaScanComplete: noOp,
    onFigmaScanError: noOp,
  } }, {
    setTimeout: (callback, delay, ...args) => setTimeout(callback, delay === 12000 ? 20 : delay, ...args),
    clearTimeout,
  });
  renderer.testProject = project;
  vm.runInContext(`
    state.projects = [testProject];
    state.selectedProjectId = testProject.id;
    state.settings = { namingTemplate: '{Project}_{Date}' };
  `, renderer);
  document.querySelector('#tab-current-project').classList.add('active');
  const promptOpen = () => !elements['modal-existing-assets'].classList.contains('hidden');
  const packageOpen = () => !elements['modal-package'].classList.contains('hidden');
  return {
    document, elements, renderer, project, current, calls, promptOpen, packageOpen,
    trigger: data => packageTrigger(data),
    // The project the renderer holds now (refreshes replace the object).
    held: () => vm.runInContext('state.projects', renderer).find(item => item.id === id),
  };
}

test('EA-R1 a decision main does not present (Figma never imported, or held back) opens no prompt from any entry point; Package continues', async () => {
  for (const linked of [true, false]) {
    const label = linked ? 'linked, never imported' : 'held back by main';
    // 1. A file render.
    {
      const f = f1DecisionFixture({ id: `ea-r1-render-${linked}`, linked });
      await f.renderer.renderFiles();
      await settleF1Turns();
      assert.ok(f.calls.workspace >= 1, `${label}: the render read main's workspace`);
      assert.equal(f.promptOpen(), false, `${label}: no prompt from a file render`);
      assert.equal(vm.runInContext('existingAssetsDecisionPaintedKey', f.renderer), null);
      // A direct ask is refused by the same gate.
      assert.equal(await f.renderer.showExistingAssetsDecisionModal(f.held()), false);
      assert.equal(f.promptOpen(), false);
    }
    // 2. A Package click: no prompt, Package continues to the review.
    {
      const f = f1DecisionFixture({ id: `ea-r1-click-${linked}`, linked });
      f.renderer.setupEventListeners();
      f.elements['btn-package'].click();
      assert.equal(await waitForF1(() => f.calls.prepare > 0), true, `${label}: the Package click continued to Package Review`);
      await settleF1Turns();
      assert.equal(f.promptOpen(), false, `${label}: no prompt from a Package click`);
      assert.equal(f.calls.preScan >= 1, true);
    }
    // 3. A package notification: no prompt, Package continues.
    {
      const f = f1DecisionFixture({ id: `ea-r1-notice-${linked}`, linked });
      f.renderer.setupMainProcessListeners();
      await f.trigger({ projectId: f.project.id });
      await waitForF1(() => f.calls.prepare > 0);
      await settleF1Turns();
      assert.equal(f.promptOpen(), false, `${label}: no prompt from a package notification`);
      assert.equal(f.calls.prepare, 1, `${label}: the notification continued to Package Review`);
    }
    // 4. The prepare branch: Package Review answers that the decision is
    //    required (it was presentable when main built it), but main no longer
    //    presents it.  The prompt is not shown; the ordinary failure is.
    {
      const f = f1DecisionFixture({ id: `ea-r1-prepare-${linked}`, linked });
      f.current.review = { error: 'asset_baseline_decision_required' };
      assert.equal(await f.renderer.showPackageModal(), false);
      await settleF1Turns();
      assert.equal(f.calls.prepare, 1);
      assert.equal(f.promptOpen(), false, `${label}: no prompt from the prepare branch`);
      assert.equal(f.packageOpen(), true, `${label}: the ordinary failure is shown, not a hidden dialog`);
    }
  }
  // Neon: a display-only fallback workspace (main's workspace unavailable)
  // never opens the prompt, even for a choice main would present.
  {
    const f = f1DecisionFixture({ id: 'ea-r1-display-only', linked: false, presentable: true, workspaceAvailable: false });
    await f.renderer.renderFiles();
    await settleF1Turns();
    assert.equal(f.promptOpen(), false, 'no prompt from a display-only workspace');
    assert.equal(await f.renderer.showExistingAssetsDecisionModal(f.held()), false);
    // A presentation without a key is not enough either.
    const keyless = f1DecisionFixture({ id: 'ea-r1-keyless', linked: false, presentable: true });
    keyless.renderer.window.crate.getAssetWorkspace = async projectId => ({
      projectId, files: keyless.current.project.files, pendingFiles: [],
      existingAssetsDecision: { presentable: true, key: '' },
    });
    await keyless.renderer.renderFiles();
    await settleF1Turns();
    assert.equal(keyless.promptOpen(), false, 'no prompt without the batch key');
  }
});

test('EA-R2 while the first import runs there is no prompt; it opens after the release\'s project update', async () => {
  const f = f1DecisionFixture({ id: 'ea-r2-project', linked: true, presentable: false });
  await f.renderer.renderFiles();
  await settleF1Turns();
  assert.equal(f.promptOpen(), false, 'no prompt while the import runs');
  // The release lands: the Figma baseline is established and main presents
  // the choice.  The renderer hears project:updated and refreshes.
  f.current.project = { ...f.project, figmaAssetBaselineEstablishedAt: 2 };
  f.current.presentable = true;
  await f.renderer.refreshProjectState(f.project.id);
  assert.equal(await waitForF1(() => f.promptOpen()), true, 'the prompt opens after the release');
  assert.equal(vm.runInContext('existingAssetsModalProjectId', f.renderer), f.project.id);
  assert.equal(vm.runInContext('existingAssetsDecisionPaintedKey', f.renderer), `f1-key:${f.project.id}`);
});

test('EA-R3 an open prompt closes when main stops presenting it (unless a choice is in flight) and on a deferred answer', async () => {
  // 1. A Figma link added while the prompt is open: it closes.
  {
    const f = f1DecisionFixture({ id: 'ea-r3-link', linked: false, presentable: true });
    await f.renderer.renderFiles();
    assert.equal(await waitForF1(() => f.promptOpen()), true, 'the prompt is open');
    f.current.project = { ...f.held(), figmaTrackedFiles: [{ status: 'tracked' }] };
    f.current.presentable = false;
    await f.renderer.refreshProjectState(f.project.id);
    assert.equal(await waitForF1(() => !f.promptOpen()), true, 'the prompt closes once main stops presenting it');
    assert.equal(vm.runInContext('existingAssetsModalProjectId', f.renderer), null);
    assert.equal(vm.runInContext('existingAssetsDecisionPaintedKey', f.renderer), null);
    assert.equal(vm.runInContext('activeModalLease', f.renderer), null);
  }
  // 2. A choice in flight keeps the prompt open through the same change;
  //    main's deferred answer then closes it.
  {
    const f = f1DecisionFixture({ id: 'ea-r3-in-flight', linked: false, presentable: true });
    await f.renderer.renderFiles();
    assert.equal(await waitForF1(() => f.promptOpen()), true);
    const answer = createDeferred();
    f.current.decisionResult = () => answer.promise;
    const pending = f.renderer.submitExistingAssetsDecision('include');
    await settleF1Turns(5);
    assert.equal(f.calls.decisions.length, 1);
    assert.deepEqual(f.calls.decisions[0], [f.project.id, 'include', `f1-key:${f.project.id}`]);
    f.current.project = { ...f.held(), figmaTrackedFiles: [{ status: 'tracked' }] };
    f.current.presentable = false;
    await f.renderer.syncExistingAssetsDecisionModal(f.held());
    assert.equal(f.promptOpen(), true, 'a choice in flight keeps the prompt open');
    answer.resolve({ success: false, error: 'asset_baseline_decision_deferred' });
    assert.equal(await pending, false);
    assert.equal(f.promptOpen(), false, 'a deferred answer closes the prompt');
    assert.equal(vm.runInContext('existingAssetsModalProjectId', f.renderer), null);
    assert.equal(vm.runInContext('existingAssetsDecisionRequest', f.renderer), null);
    assert.equal(vm.runInContext('activeModalLease', f.renderer), null);
  }
  // 3. A prompt opened by a Package click: a deferred answer closes it and
  //    leaves no continuation into Package behind (Neon).
  {
    const f = f1DecisionFixture({ id: 'ea-r3-package', linked: false, presentable: true });
    f.current.review = { error: 'asset_baseline_decision_required' };
    assert.equal(await f.renderer.showPackageModal(), false);
    assert.equal(await waitForF1(() => f.promptOpen()), true, 'the prepare branch opened the prompt');
    assert.notEqual(vm.runInContext('existingAssetsDecisionContinuesPackage', f.renderer), null);
    f.current.decisionResult = { success: false, error: 'asset_baseline_decision_deferred' };
    assert.equal(await f.renderer.submitExistingAssetsDecision('skip'), false);
    assert.equal(f.promptOpen(), false);
    assert.equal(vm.runInContext('existingAssetsDecisionContinuesPackage', f.renderer), null);
    assert.equal(vm.runInContext('existingAssetsDecisionPaintedKey', f.renderer), null);
    assert.equal(f.calls.prepare, 1, 'no Package Review follows a deferred answer');
  }
  // 4. Hiding the prompt any other way clears the painted key and the
  //    continuation too.
  {
    const f = f1DecisionFixture({ id: 'ea-r3-hide', linked: false, presentable: true });
    f.current.review = { error: 'asset_baseline_decision_required' };
    await f.renderer.showPackageModal();
    assert.equal(await waitForF1(() => f.promptOpen()), true);
    f.renderer.hideExistingAssetsDecisionModal();
    assert.equal(vm.runInContext('existingAssetsDecisionContinuesPackage', f.renderer), null);
    assert.equal(vm.runInContext('existingAssetsDecisionPaintedKey', f.renderer), null);
  }
});

test('PR 2A: only Changed and Not scanned badges are clickable buttons on watching projects in Workspace and Review Assets; Version not checked / Ready / Blocked / Scanning / paused stay spans', () => {
  const findAllButtons = (root, out = []) => {
    if (!root) return out;
    if (root.tagName === 'BUTTON') out.push(root);
    for (const child of root.children || []) findAllButtons(child, out);
    return out;
  };
  const findStatusBadge = node => {
    if (!node) return null;
    if (String(node.className || '').includes('file-status-badge')) return node;
    for (const child of node.children || []) {
      const found = findStatusBadge(child);
      if (found) return found;
    }
    return null;
  };
  const renderWithStatus = (projectStatus) => {
    const { document, elements } = createInteractiveRendererDom();
    const project = {
      id: `figma-2a-render-${projectStatus}`,
      status: projectStatus,
      figmaScopeMode: 'entire-file',
      figmaTrackedFiles: [
        { key: 'K1' }, { key: 'K2' }, { key: 'K3' }, { key: 'K4' }, { key: 'K5' }, { key: 'K6' },
      ],
      files: [],
      pendingFiles: [],
      excludedAssetKeys: [],
    };
    const renderer = loadRendererHelpers(document, {
      crate: { scanFigmaProject: async () => ({ success: true }) },
    });
    renderer.renderAssetWorkspace(project, {
      trackedFigmaFiles: [
        { displayName: 'Changed File', figmaSourceIdentity: 'id-1', figmaScanStatus: 'waiting' },
        { displayName: 'Unscanned File', figmaSourceIdentity: 'id-2', figmaScanStatus: 'pending' },
        { displayName: 'Unchecked File', figmaSourceIdentity: 'id-3', figmaScanStatus: 'waiting', figmaScanNote: 'version-not-checked' },
        { displayName: 'Ready File', figmaSourceIdentity: 'id-4', figmaScanStatus: 'ready' },
        { displayName: 'Blocked File', figmaSourceIdentity: 'id-5', figmaScanStatus: 'blocked' },
        { displayName: 'Scanning File', figmaSourceIdentity: 'id-6', figmaScanStatus: 'scanning' },
      ],
    }, []);
    return elements;
  };

  const watchingElements = renderWithStatus('watching');
  for (const listId of ['project-file-list', 'working-assets-list']) {
    const rows = [...watchingElements[listId].children];
    const rowByName = name => rows.find(item => getElementTreeText(item).includes(name));
    for (const [name, expectedLabel, expectedTitle] of [
      ['Changed File', 'Changed', 'This Figma file changed. Click Changed to read it.'],
      ['Unscanned File', 'Not scanned', 'Crate has no verified scan of this Figma file. Click Not scanned to read it.'],
    ]) {
      const row = rowByName(name);
      assert.ok(row, `${listId}: ${name} rendered`);
      const badge = findStatusBadge(row);
      assert.ok(badge, `${listId}: ${name} has badge`);
      assert.equal(badge.tagName, 'BUTTON', `${listId}: ${name} badge is clickable button`);
      // Focus fix: the help names the label it is on, not Settings.
      assert.equal(badge.title, expectedTitle, `${listId}: ${name} tooltip points to the label`);
      assert.equal(badge.type, 'button');
      assert.equal(badge.textContent, expectedLabel);
      assert.equal(String(badge.className).includes('figma-scan-trigger'), true);
      assert.equal(badge.getAttribute('data-project-id'), 'figma-2a-render-watching');
      assert.equal(badge.getAttribute('aria-label'), `${expectedLabel} — check ${name} now`);
      // No second permanent button is added to the row.
      assert.equal(findAllButtons(row).length, 1, `${listId}: ${name} adds no extra permanent button`);
    }
    for (const [name, expectedLabel, expectedTitle] of [
      ['Unchecked File', 'Version not checked', "Crate couldn't check this file's version. Use Scan Now in Settings to read it."],
      ['Ready File', 'Ready', null],
      ['Blocked File', 'Blocked', null],
      ['Scanning File', 'Scanning', null],
    ]) {
      const row = rowByName(name);
      assert.ok(row, `${listId}: ${name} rendered`);
      const badge = findStatusBadge(row);
      assert.ok(badge, `${listId}: ${name} has badge`);
      assert.equal(badge.tagName, 'SPAN', `${listId}: ${name} stays a non-clickable span`);
      assert.equal(badge.textContent, expectedLabel);
      if (expectedTitle) assert.equal(badge.title, expectedTitle);
      assert.equal(findAllButtons(row).length, 0, `${listId}: ${name} has no permanent scan button`);
    }
  }

  const pausedElements = renderWithStatus('paused');
  for (const listId of ['project-file-list', 'working-assets-list']) {
    const rows = [...pausedElements[listId].children];
    for (const name of ['Changed File', 'Unscanned File', 'Unchecked File']) {
      const row = rows.find(item => getElementTreeText(item).includes(name));
      assert.ok(row, `${listId}: paused ${name} rendered`);
      const badge = findStatusBadge(row);
      assert.equal(badge.tagName, 'SPAN', `${listId}: paused ${name} stays a non-clickable span`);
    }
  }
});

test('PR 2A: clicking Changed or Not scanned invokes scanFigmaProject with inline Checking…, duplicate-click guard across Workspace and Review Assets, no modal, and restores cleanly', async () => {
  const collectByClass = (root, cls, out = []) => {
    if (!root) return out;
    if (String(root.className || '').split(/\s+/).includes(cls)) out.push(root);
    for (const child of root.children || []) collectByClass(child, cls, out);
    return out;
  };
  const { document, elements } = createInteractiveRendererDom();
  const originalQueryAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => {
    if (selector === '.figma-scan-trigger') return collectByClass(document.body, 'figma-scan-trigger');
    if (selector === '.figma-scan-progress') return collectByClass(document.body, 'figma-scan-progress');
    return originalQueryAll(selector);
  };

  const scanCalls = [];
  let pendingScan = createDeferred();
  const project = {
    id: 'figma-2a-click',
    status: 'watching',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'K_CLICK' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      scanFigmaProject: async (projectId) => {
        scanCalls.push(projectId);
        return pendingScan.promise;
      },
    },
  });
  vm.runInContext(`state.projects = [${JSON.stringify(project)}]; state.selectedProjectId = ${JSON.stringify(project.id)};`, renderer);
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Brand System', figmaSourceIdentity: 'id-click', figmaScanStatus: 'waiting' },
    ],
  }, []);

  const workspaceTrigger = collectByClass(elements['project-file-list'], 'figma-scan-trigger')[0];
  const reviewTrigger = collectByClass(elements['working-assets-list'], 'figma-scan-trigger')[0];
  assert.ok(workspaceTrigger && reviewTrigger, 'both Workspace and Review Assets render clickable triggers');
  assert.equal(workspaceTrigger.textContent, 'Changed');
  assert.equal(reviewTrigger.textContent, 'Changed');

  // Click from Project Workspace
  workspaceTrigger.click();
  assert.deepEqual(scanCalls, ['figma-2a-click']);
  assert.equal(workspaceTrigger.disabled, true);
  assert.equal(reviewTrigger.disabled, true);
  assert.equal(workspaceTrigger.textContent, 'Checking…');
  assert.equal(reviewTrigger.textContent, 'Checking…');
  assert.equal(workspaceTrigger.getAttribute('aria-busy'), 'true');
  assert.equal(reviewTrigger.getAttribute('aria-busy'), 'true');
  assert.equal(vm.runInContext('activeModalLease', renderer), null, 'clicking never opens a modal');

  // Duplicate clicks on Workspace AND Review Assets while in flight are ignored
  workspaceTrigger.click();
  reviewTrigger.click();
  assert.deepEqual(scanCalls, ['figma-2a-click'], 'duplicate-click guard blocks extra calls across both lists');

  // A mid-scan re-render preserves the Checking… disabled state
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Brand System', figmaSourceIdentity: 'id-click', figmaScanStatus: 'pending' },
    ],
  }, []);
  const rebuiltReviewTrigger = collectByClass(elements['working-assets-list'], 'figma-scan-trigger')[0];
  assert.equal(rebuiltReviewTrigger.textContent, 'Checking…');
  assert.equal(rebuiltReviewTrigger.disabled, true);

  // Resolve first scan -> buttons restore to idle label ("Not scanned" after re-render)
  pendingScan.resolve({ success: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  const restoredWorkspaceTrigger = collectByClass(elements['project-file-list'], 'figma-scan-trigger')[0];
  const restoredReviewTrigger = collectByClass(elements['working-assets-list'], 'figma-scan-trigger')[0];
  assert.equal(restoredWorkspaceTrigger.disabled, false);
  assert.equal(restoredReviewTrigger.disabled, false);
  assert.equal(restoredWorkspaceTrigger.textContent, 'Not scanned');
  assert.equal(restoredReviewTrigger.textContent, 'Not scanned');
  assert.equal(restoredReviewTrigger.getAttribute('aria-busy'), 'false');

  // Now click from Review Assets on the Not scanned badge
  pendingScan = createDeferred();
  restoredReviewTrigger.click();
  assert.deepEqual(scanCalls, ['figma-2a-click', 'figma-2a-click']);
  assert.equal(restoredWorkspaceTrigger.textContent, 'Checking…');
  assert.equal(restoredReviewTrigger.textContent, 'Checking…');
  pendingScan.resolve({ success: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(restoredReviewTrigger.disabled, false);
  assert.equal(restoredReviewTrigger.textContent, 'Not scanned');
});

test('PR 2A: rate-limited click shows inline Waiting for Figma state without modal; non-rate-limit error shows toast; Settings scan-started shares in-flight guard', async () => {
  const collectByClass = (root, cls, out = []) => {
    if (!root) return out;
    if (String(root.className || '').split(/\s+/).includes(cls)) out.push(root);
    for (const child of root.children || []) collectByClass(child, cls, out);
    return out;
  };
  const { document, elements } = createInteractiveRendererDom();
  const originalQueryAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => {
    if (selector === '.figma-scan-trigger') return collectByClass(document.body, 'figma-scan-trigger');
    if (selector === '.figma-scan-progress') return collectByClass(document.body, 'figma-scan-progress');
    return originalQueryAll(selector);
  };

  let nextResult = { success: true };
  const scanCalls = [];
  const listeners = {};
  const project = {
    id: 'figma-2a-wait',
    status: 'watching',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'K_WAIT' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      scanFigmaProject: async (projectId) => {
        scanCalls.push(projectId);
        return nextResult;
      },
      onFigmaAuthError: fn => { listeners.authError = fn; },
      onFigmaScanStarted: fn => { listeners.scanStarted = fn; },
      onFigmaScanComplete: fn => { listeners.scanComplete = fn; },
      onFigmaScanProgress: fn => { listeners.scanProgress = fn; },
      onFigmaScanError: fn => { listeners.scanError = fn; },
      onFilesUpdated: () => {},
      onProjectUpdated: () => {},
      onPendingFilesUpdated: () => {},
      onPackageTrigger: () => {},
    },
  });
  renderer.setupMainProcessListeners();
  vm.runInContext(`state.projects = [${JSON.stringify(project)}]; state.selectedProjectId = ${JSON.stringify(project.id)};`, renderer);
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Waiting File', figmaSourceIdentity: 'id-wait', figmaScanStatus: 'waiting' },
    ],
  }, []);

  const trigger = collectByClass(elements['project-file-list'], 'figma-scan-trigger')[0];
  const progressLines = collectByClass(document.body, 'figma-scan-progress');
  assert.equal(progressLines.length, 2, 'both Workspace and Review Assets have a progress line');

  for (const [phase, current, total, text] of [
    ['links', 3, null, 'Getting links for 3 image references…'],
    ['exporting', 1, 3, 'Waiting for exports · 1/3 fetched'],
    ['transferring', 2, 3, 'Retrieved 2 of 3 files'],
    ['idle', null, null, ''],
  ]) {
    listeners.scanProgress({ projectId: project.id, phase, current, total, timestamp: Date.now() });
    if (phase === 'exporting') {
      listeners.scanComplete({ projectId: project.id, filesFound: 1, assetsFound: 0, addedCount: 0, timestamp: Date.now() });
    }
    assert.deepEqual(progressLines.map(line => line.textContent), [text, text]);
  }

  // 1. Rate-limited response sets inline wait state with no modal
  const retryAt = Date.now() + 90_000;
  nextResult = { success: false, rateLimited: true, retryAt, error: 'Figma rate limit reached.' };
  trigger.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const expectedWait = `Waiting for Figma until ${new Date(retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  assert.equal(progressLines[0].textContent, expectedWait);
  assert.equal(progressLines[1].textContent, expectedWait);
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.textContent, 'Changed');
  assert.equal(vm.runInContext('activeModalLease', renderer), null);

  // 2. Non-rate-limited error shows non-blocking toast, no modal, restores badge
  assert.equal(elements['toast-message']?.textContent || '', '', 'rate-limited wait does not pop a toast');
  nextResult = { success: false, error: 'Figma not connected' };
  trigger.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(elements['toast-message'].textContent, 'Figma not connected');
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.textContent, 'Changed');
  assert.equal(vm.runInContext('activeModalLease', renderer), null);

  // 3. Settings Scan Now emitting figma:scan-started disables badge and blocks clicks until complete
  const callsBefore = scanCalls.length;
  listeners.scanStarted({ projectId: project.id, source: 'manual', timestamp: Date.now() });
  assert.equal(trigger.disabled, true);
  assert.equal(trigger.textContent, 'Checking…');
  trigger.click();
  assert.equal(scanCalls.length, callsBefore, 'Settings scan-started guards inline badge clicks');
  listeners.scanComplete({ projectId: project.id, filesFound: 1, assetsFound: 0, addedCount: 0, timestamp: Date.now() });
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.textContent, 'Changed');
});

test('PR 2A B1: Settings Scan Now clears Checking… on early stop without terminal event, and preserves concurrent badge-owned scans', async () => {
  const collectByClass = (root, cls, out = []) => {
    if (!root) return out;
    if (String(root.className || '').split(/\s+/).includes(cls)) out.push(root);
    for (const child of root.children || []) collectByClass(child, cls, out);
    return out;
  };
  const { document, elements } = createInteractiveRendererDom();
  const originalQueryAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => {
    if (selector === '.figma-scan-trigger') return collectByClass(document.body, 'figma-scan-trigger');
    if (selector === '.figma-scan-progress') return collectByClass(document.body, 'figma-scan-progress');
    return originalQueryAll(selector);
  };

  let scanNowDeferred = null;
  let badgeDeferred = null;
  const listeners = {};
  const project = {
    id: 'figma-2a-b1',
    status: 'watching',
    figmaScopeMode: 'entire-file',
    figmaTrackedFiles: [{ key: 'K_B1' }],
    files: [],
    pendingFiles: [],
    excludedAssetKeys: [],
  };
  const renderer = loadRendererHelpers(document, {
    crate: {
      figmaScanNow: async () => scanNowDeferred.promise,
      scanFigmaProject: async () => badgeDeferred.promise,
      onFigmaAuthError: fn => { listeners.authError = fn; },
      onFigmaScanStarted: fn => { listeners.scanStarted = fn; },
      onFigmaScanComplete: fn => { listeners.scanComplete = fn; },
      onFigmaScanProgress: fn => { listeners.scanProgress = fn; },
      onFigmaScanError: fn => { listeners.scanError = fn; },
      onFilesUpdated: () => {},
      onProjectUpdated: () => {},
      onPendingFilesUpdated: () => {},
      onPackageTrigger: () => {},
    },
  });
  renderer.setupEventListeners();
  renderer.setupMainProcessListeners();
  vm.runInContext(`state.projects = [${JSON.stringify(project)}]; state.selectedProjectId = ${JSON.stringify(project.id)};`, renderer);
  renderer.renderAssetWorkspace(project, {
    trackedFigmaFiles: [
      { displayName: 'Early Stop File', figmaSourceIdentity: 'id-b1', figmaScanStatus: 'pending' },
    ],
  }, []);

  const workspaceTrigger = collectByClass(elements['project-file-list'], 'figma-scan-trigger')[0];
  const reviewTrigger = collectByClass(elements['working-assets-list'], 'figma-scan-trigger')[0];
  assert.equal(workspaceTrigger.textContent, 'Not scanned');
  assert.equal(reviewTrigger.textContent, 'Not scanned');

  // 1. Settings Scan Now emits scan-started, then exits early with { triggered: 1 } and NO scan-complete/scan-error.
  scanNowDeferred = createDeferred();
  elements['btn-figma-scan-now'].click();
  listeners.scanStarted({ projectId: project.id, source: 'manual', timestamp: Date.now() });
  assert.equal(workspaceTrigger.disabled, true);
  assert.equal(reviewTrigger.disabled, true);
  assert.equal(workspaceTrigger.textContent, 'Checking…');
  assert.equal(reviewTrigger.textContent, 'Checking…');

  scanNowDeferred.resolve({ triggered: 1, skipped: 0, totalAddedCount: 0 });
  await scanNowDeferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, false, 'Workspace badge is not stuck on Checking…');
  assert.equal(reviewTrigger.disabled, false, 'Review Assets badge is not stuck on Checking…');
  assert.equal(workspaceTrigger.textContent, 'Not scanned');
  assert.equal(reviewTrigger.textContent, 'Not scanned');
  assert.equal(workspaceTrigger.getAttribute('aria-busy'), 'false');
  assert.equal(reviewTrigger.getAttribute('aria-busy'), 'false');

  // 2. Settings Scan Now + racing badge click that receives { inFlight: true, skipped: true } (keepInFlight),
  //    then Settings Scan Now exits early with no terminal event -> badge still recovers cleanly.
  scanNowDeferred = createDeferred();
  badgeDeferred = createDeferred();
  elements['btn-figma-scan-now'].click();
  workspaceTrigger.click(); // raced before scan-started
  badgeDeferred.resolve({ success: true, inFlight: true, skipped: true });
  await badgeDeferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, true, 'badge stays busy while Settings Scan Now is still running');
  assert.equal(workspaceTrigger.textContent, 'Checking…');

  scanNowDeferred.resolve({ triggered: 1, skipped: 0, totalAddedCount: 0 });
  await scanNowDeferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, false, 'Settings finally clears keepInFlight busy state');
  assert.equal(workspaceTrigger.textContent, 'Not scanned');
  assert.equal(reviewTrigger.textContent, 'Not scanned');

  // 3. Badge scan owns the flight; clicking Settings Scan Now (both { triggered: 0, inFlight: true } and thrown error)
  //    must NOT clear the badge-owned Checking… state before the badge scan settles.
  badgeDeferred = createDeferred();
  workspaceTrigger.click();
  assert.equal(workspaceTrigger.disabled, true);
  assert.equal(workspaceTrigger.textContent, 'Checking…');

  scanNowDeferred = createDeferred();
  elements['btn-figma-scan-now'].click();
  scanNowDeferred.resolve({ triggered: 0, skipped: 1, inFlight: true, totalAddedCount: 0 });
  await scanNowDeferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, true, 'Settings noop must not clear a badge-owned scan');
  assert.equal(workspaceTrigger.textContent, 'Checking…');

  scanNowDeferred = createDeferred();
  elements['btn-figma-scan-now'].click();
  scanNowDeferred.reject(new Error('ipc error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, true, 'Settings failure must not clear a badge-owned scan');
  assert.equal(workspaceTrigger.textContent, 'Checking…');

  badgeDeferred.resolve({ success: true });
  await badgeDeferred.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspaceTrigger.disabled, false);
  assert.equal(workspaceTrigger.textContent, 'Not scanned');
  assert.equal(reviewTrigger.textContent, 'Not scanned');
});

test('Phase 2C: deferred Figma rows render generic icon with zero getFileVisual IPC, hide guessed extensions, and surface unavailable badges and recovery copy', () => {
  const { document } = createInteractiveRendererDom();
  let visualIpcCalls = 0;
  const renderer = loadRendererHelpers(document, {
    crate: {
      getFileVisual: async () => {
        visualIpcCalls += 1;
        return { kind: 'thumbnail', dataUrl: 'data:image/png;base64,AAAA' };
      },
    },
  });
  const project = {
    id: 'p-phase2c-ui',
    name: 'Phase 2C UI',
    status: 'watching',
    figmaScopeMode: 'current-page',
    figmaTrackedFiles: [{ key: 'FIG2C', name: 'Brand Deck' }],
    assetBaseline: { status: 'included', decision: 'include', establishedAt: 1 },
    excludedAssetKeys: [],
  };
  const deferredRow = {
    fileId: 'figma-asset:FIG2C:img-hero-v2',
    path: null,
    name: 'hero.v2',
    ext: '',
    source: 'figma-auto',
    assetOrigin: 'existing',
    bytesDeferred: true,
    visualIdentity: 'vis-hero-v2',
    visualRevision: 'rev-hero-v2',
    excluded: false,
  };
  const unavailableRow = {
    ...deferredRow,
    fileId: 'figma-asset:FIG2C:img-missing',
    name: 'Missing Hero',
    visualIdentity: 'vis-missing',
    figmaAssetUnavailable: true,
  };
  const hydratedRow = {
    ...deferredRow,
    path: '/Users/synthetic/figma-assets/Hero.jpg',
    name: 'Hero.jpg',
    ext: '.jpg',
    bytesDeferred: false,
  };

  assert.equal(renderer.getFileExtension(deferredRow), '', 'deferred dotted layer name never leaks a fake extension');
  assert.equal(renderer.getFileExtension(hydratedRow), '.jpg', 'hydrated row reports its real detected extension');

  const keyDeferred = renderer.getRendererItemSignature(deferredRow);
  const keyUnavailable = renderer.getRendererItemSignature({ ...deferredRow, figmaAssetUnavailable: true });
  const keyHydrated = renderer.getRendererItemSignature(hydratedRow);
  assert.notEqual(keyDeferred, keyUnavailable, 'virtual row render key invalidates on figmaAssetUnavailable change');
  assert.notEqual(keyDeferred, keyHydrated, 'virtual row render key invalidates on bytesDeferred change');

  const visual = renderer.createFileVisual(deferredRow, 'existing', project);
  assert.ok(visual, 'deferred row still gets a generic visual container');
  assert.equal(visualIpcCalls, 0, 'deferred row never calls getFileVisual IPC');

  const collectBadges = (root) => {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (String(node.className || '').split(/\s+/).includes('file-status-badge')) out.push(node.textContent);
      for (const child of node.children || []) walk(child);
    };
    walk(root);
    return out;
  };
  const rowUnavailable = renderer.createAssetFileRow(project, unavailableRow);
  const badgesUnavailable = collectBadges(rowUnavailable);
  assert.ok(badgesUnavailable.includes('Unavailable'), `unavailable badge shown for included unavailable row: ${JSON.stringify(badgesUnavailable)}`);

  const rowExcludedUnavailable = renderer.createAssetFileRow(
    { ...project, excludedAssetKeys: [unavailableRow.fileId] },
    { ...unavailableRow, excluded: true, included: false },
    { excluded: true }
  );
  const badgesExcluded = collectBadges(rowExcludedUnavailable);
  assert.equal(badgesExcluded.includes('Unavailable'), false, 'excluded unavailable row omits the Unavailable badge');
  assert.equal(visualIpcCalls, 0, 'rendering deferred and unavailable rows triggers zero getFileVisual IPC calls');

  const unavailableMsg = renderer.getPackageReviewRecoveryMessage('figma_assets_unavailable');
  assert.match(unavailableMsg, /no longer available in Figma/i);
  assert.match(unavailableMsg, /Exclude them/i);
  const hydrationMsg = renderer.getPackageReviewRecoveryMessage('figma_assets_need_hydration');
  assert.match(hydrationMsg, /finish downloading/i);
});
