'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { launch } = require('../../tests/asset-controls-cdp-helper');

// Serialized into the production page. Only the backend and visibility events
// are synthetic. Use fresh values on every read, as with Electron IPC.
function bootstrap(size) {
  const projects = ['a', 'b', 'c'].map(id => ({
    id, name: id, status: id === 'a' ? 'watching' : 'paused',
    pendingFiles: [], excludedAssetKeys: [], assetBaseline: { status: 'included', decision: 'include' },
    files: Array.from({ length: size }, (_, i) => ({
      path: '/synthetic/' + id + '/' + i + '.png', name: i + '.png', ext: '.png',
      projectRole: 'asset', assetOrigin: 'added', included: true, excluded: false,
      visualIdentity: id + i, visualRevision: '1',
    })),
  }));
  let files, pending, targeted, summaries, workspace, revision = 0, errors = 0;
  const ignore = () => {};
  window.addEventListener('error', () => { errors++; });
  window.addEventListener('unhandledrejection', () => { errors++; });
  window.crate = {
    onFilesUpdated: fn => { files = fn; }, onPendingFilesUpdated: fn => { pending = fn; },
    onProjectUpdated: ignore, onPackageTrigger: ignore, onFigmaAuthError: ignore,
    onFigmaScanStarted: ignore, onFigmaScanComplete: ignore, onFigmaScanError: ignore,
    getProject: async id => { targeted++; return structuredClone(projects.find(p => p.id === id)); },
    getProjectsSummary: async () => { summaries++; return structuredClone(projects); },
    getAssetWorkspace: async projectId => {
      workspace++;
      return { projectId, files: structuredClone(projects[0].files), pendingFiles: [], excludedPendingFiles: [] };
    },
    getFileVisual: async () => ({ kind: 'fallback' }),
  };
  function hide(value) {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  window.startFixture = async () => {
    accountStatus = { revision: 1, state: 'signed_in', canUseWorkspace: true, identity: { id: 'fixture' } };
    renderAccount();
    document.querySelector('#tab-projects').classList.remove('active');
    document.querySelector('#tab-current-project').classList.add('active');
    state.projects = structuredClone(projects);
    state.selectedProjectId = 'a';
    setupMainProcessListeners();
    await renderFiles();
    window.dispatchEvent(new Event('focus'));
    const dot = document.querySelector('#files-status-dot');
    return {
      visible: dot.getBoundingClientRect().width > 0,
      animation: getComputedStyle(dot).animationName,
      blur: getComputedStyle(document.querySelector('.app-content')).backdropFilter,
      version: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0],
    };
  };

  window.replay = async () => {
    targeted = summaries = workspace = 0;
    const selected = state.projects[0];
    const start = performance.now();
    hide(true);
    for (let n = 0; n < 10; n++) {
      const project = projects[1 + n % 2];
      project.files[0].name = 'change-' + (++revision) + '.png';
      const event = { projectId: project.id, revision };
      files(event);
      pending(event);
      await projectRefreshInFlight;
    }
    const hiddenReads = targeted + summaries;
    hide(false);
    await projectRefreshInFlight;
    const wallMs = performance.now() - start;
    const current = state.selectedProjectId === 'a' && state.projects[0] === selected &&
      state.assetWorkspace?.files?.length === size &&
      projects.every((project, i) => state.projects[i]?.files?.length === size &&
        state.projects[i].files[0].name === project.files[0].name);
    return { wallMs, current, errors, targeted, summaries, workspace, hiddenReads };
  };
}

function stageRenderer(source, rendererDir) {
  fs.mkdirSync(rendererDir);
  for (const file of ['index.html', 'app.js', 'styles.css']) {
    let body = source('renderer/' + file);
    if (file === 'index.html') body = body.replace(/<link[^>]+https:\/\/[^>]+>/gu, '');
    fs.writeFileSync(path.join(rendererDir, file), body);
  }
}

async function openRenderer(rendererDir, size, candidate, openPage) {
  const page = await openPage({ rendererDir, bootstrapSource: `(${bootstrap})(${size});` });
  try {
    await page.emulateReducedMotion(false);
    const idle = await page.evaluate('startFixture()');
    if (!idle.visible || (candidate
      ? idle.animation !== 'none' || idle.blur !== 'none'
      : idle.animation !== 'pulse' || !idle.blur?.startsWith('blur('))) {
      throw new Error('Unexpected watching indicator or backdrop');
    }
    const cpu = await page.startCpuMetrics();
    async function sample(rate) {
      await page.setCpuSlowdown(rate);
      const start = await cpu();
      const result = await page.evaluate('replay()');
      result.cpuMs = (await cpu()) - start;
      if (result.errors || !result.current || result.workspace ||
          result.targeted !== (candidate ? 0 : 10) || result.summaries !== (candidate ? 1 : 0) ||
          result.hiddenReads !== (candidate ? 0 : 10)) {
        throw new Error('Hidden refresh or project state mismatch');
      }
      return result;
    }
    return { idle, sample, close: page.close };
  } catch (error) {
    await page.close();
    throw error;
  }
}

function findElectron() {
  if (process.platform !== 'darwin') return null;
  const suffix = '/Electron.app/Contents/MacOS/Electron';
  const executable = process.env.CRATE_CPU_ELECTRON || path.resolve('node_modules/electron/dist' + suffix);
  if (!path.isAbsolute(executable) || !executable.endsWith(suffix) || !fs.existsSync(executable)) return null;
  return executable;
}

async function runRenderer({ sources, root, browser, electron, size, profiles, runs, compare }) {
  const dir = key => path.join(root, 'renderer-' + key);
  for (const key of ['before', 'after']) stageRenderer(sources[key], dir(key));
  if (browser) {
    const openPage = options => launch({ ...options, browser, isolated: true });
    const result = await compare(key => openRenderer(dir(key), size, key === 'after', openPage), profiles, runs);
    return { driver: 'Chrome', ...result };
  }
  // Give the development runtime only the two staged pages and the test
  // settings. Do not start the Crate application or load its preload script.
  fs.writeFileSync(path.join(root, 'renderer-input.json'), JSON.stringify({ size, profiles, runs }));
  const job = spawnSync(electron, [
    '--user-data-dir=' + path.join(root, 'electron-profile'), '--use-mock-keychain',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND', path.join(__dirname, 'electron.js'),
  ], {
    cwd: root, stdio: 'ignore', timeout: 120000,
    env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  const output = path.join(root, 'renderer-output.json');
  if (!fs.existsSync(output)) throw new Error('Electron replay failed to finish (' + (job.error?.code || 'runtime') + ')');
  const result = JSON.parse(fs.readFileSync(output, 'utf8'));
  if (job.status !== 0 || result.rows?.length !== profiles.length) {
    throw new Error('Electron replay failed at ' + (result.stage || 'completion'));
  }
  return result;
}

module.exports = { findElectron, runRenderer, openRenderer };
