const { contextBridge, ipcRenderer, webUtils } = require('electron');

try {
  if (typeof ipcRenderer.send === 'function') ipcRenderer.send('startup:preload-entered');
} catch (_) {}

function packageDroppedFile(file) {
  let filePath = '';
  try {
    filePath = webUtils.getPathForFile(file);
  } catch (_) {
    return Promise.resolve({ error: 'file_unavailable' });
  }
  if (typeof filePath !== 'string' || !filePath) {
    return Promise.resolve({ error: 'file_unavailable' });
  }
  return ipcRenderer.invoke('v2:package-file', filePath);
}

contextBridge.exposeInMainWorld('crate', {
  // Main owns account credentials; only sanitized status crosses this bridge.
  getAccount: () => ipcRenderer.invoke('account:get'),
  beginAccountSignIn: () => ipcRenderer.invoke('account:begin'),
  reopenAccountBrowser: () => ipcRenderer.invoke('account:reopen'),
  cancelAccountSignIn: () => ipcRenderer.invoke('account:cancel'),
  signOutAccount: () => ipcRenderer.invoke('account:logout'),
  manageAccount: () => ipcRenderer.invoke('account:manage'),
  refreshAccount: () => ipcRenderer.invoke('account:refresh'),
  onAccountChanged: callback => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('account:changed', listener);
    return () => ipcRenderer.removeListener('account:changed', listener);
  },

  // Projects
  getProjects: () => ipcRenderer.invoke('projects:get-all'),
  getProjectsSummary: () => ipcRenderer.invoke('projects:get-all-summary'),
  getProject: projectId => ipcRenderer.invoke('projects:get-one', projectId),
  createProject: (name, type, figmaScopeMode, figmaUrl) => ipcRenderer.invoke('projects:create', name, type, figmaScopeMode, figmaUrl),
  setProjectFigmaLink: (projectId, payload) => ipcRenderer.invoke('projects:set-figma-link', projectId, payload),
  startWatching: (id) => ipcRenderer.invoke('projects:start-watching', id),
  pauseProject: (id) => ipcRenderer.invoke('projects:pause', id),
  getFiles: (id) => ipcRenderer.invoke('projects:get-files', id),
  getAssetWorkspace: (projectId) => ipcRenderer.invoke('projects:get-asset-workspace', projectId),
  getFileVisual: (projectId, visualIdentity, visualRevision) => ipcRenderer.invoke('projects:get-file-visual', projectId, visualIdentity, visualRevision),
  // PR #385 (D-11): the key of the batch the user saw, when the caller has one.
  setExistingAssetsDecision: (projectId, decision, populationKey) => (populationKey === undefined
    ? ipcRenderer.invoke('projects:set-existing-assets-decision', projectId, decision)
    : ipcRenderer.invoke('projects:set-existing-assets-decision', projectId, decision, populationKey)),
  setWorkingSourceSelection: (projectId, visualIdentity, request) => ipcRenderer.invoke('projects:set-working-source-selection', projectId, visualIdentity, request),
  resolveWorkingSourceContinuation: (projectId, request) => ipcRenderer.invoke('projects:resolve-working-source-continuation', projectId, request),
  resolveWorkingFileChoice: (projectId, request) => ipcRenderer.invoke('projects:resolve-working-file-choice', projectId, request),
  removeFile: (projectId, filePath) => ipcRenderer.invoke('projects:remove-file', projectId, filePath),
  addFiles: (projectId, operationId) => ipcRenderer.invoke('projects:add-files', projectId, operationId),
  cancelAddFiles: (projectId, operationId) => ipcRenderer.invoke('projects:cancel-add-files', projectId, operationId),
  preparePackageReview: (id, outputPath, preScanProofToken) => preScanProofToken !== undefined
    ? ipcRenderer.invoke('projects:prepare-package-review', id, outputPath, preScanProofToken)
    : (outputPath === undefined
      ? ipcRenderer.invoke('projects:prepare-package-review', id)
      : ipcRenderer.invoke('projects:prepare-package-review', id, outputPath)),
  packageReviewClosed: (projectId, reviewToken) => ipcRenderer.invoke('projects:package-review-closed', projectId, reviewToken),
  packageProject: (id, outputPath, reviewToken, preScanProofToken) => preScanProofToken !== undefined
    ? ipcRenderer.invoke('projects:package', id, outputPath, reviewToken, preScanProofToken)
    : ipcRenderer.invoke('projects:package', id, outputPath, reviewToken),
  listInstalledFonts: (projectId) => ipcRenderer.invoke('fonts:list-installed', projectId),
  addInstalledFonts: (projectId, families) => ipcRenderer.invoke('fonts:add-installed', projectId, { families }),
  chooseInstalledFontCopy: (projectId, offerId) => ipcRenderer.invoke('fonts:choose-installed-copy', projectId, offerId),
  addFontFiles: (projectId) => ipcRenderer.invoke('fonts:add-files', projectId),
  setFontRowChoice: (projectId, rowKey, choice) => ipcRenderer.invoke('fonts:set-row-choice', projectId, rowKey, choice),
  confirmFontLicence: (projectId, rowKey, sha256, confirmed) => ipcRenderer.invoke('fonts:confirm-licence', projectId, rowKey, { sha256, confirmed }),
  selectOutputFolder: () => ipcRenderer.invoke('projects:select-output'),
  deleteProject: (id) => ipcRenderer.invoke('projects:delete', id),
  deleteAllProjects: () => ipcRenderer.invoke('projects:delete-all'),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSetting: (key, value) => ipcRenderer.invoke('settings:update', key, value),

  // Usage
  getUsage: () => ipcRenderer.invoke('usage:get'),

  // Shell
  openFolder: (path) => ipcRenderer.invoke('shell:open-folder', path),

  // Inactivity responses
  keepWatching: (projectId) => ipcRenderer.invoke('inactivity:keep-watching', projectId),
  inactivityPause: (projectId) => ipcRenderer.invoke('inactivity:pause', projectId),

  // Pre-package session scan — finds files accessed since project started
  preScanSession: (projectId) => ipcRenderer.invoke('projects:pre-package-scan', projectId),

  // Tier 2 pending file decisions (reserved for future use)
  acceptPending: (projectId, filePath) => ipcRenderer.invoke('projects:accept-pending', projectId, filePath),
  rejectPending: (projectId, filePath) => ipcRenderer.invoke('projects:reject-pending', projectId, filePath),
  decidePendingBatch: (projectId, decision, targets) => ipcRenderer.invoke('projects:decide-pending-batch', projectId, decision, targets),

  // V2 Quick Package
  v2BrowseFile: () => ipcRenderer.invoke('v2:browse-file'),
  v2PackageFile: (filePath) => ipcRenderer.invoke('v2:package-file', filePath),
  v2PackageDroppedFile: packageDroppedFile,

  // Figma Integration (Auto-Tracking)
  getFigmaStatus: () => ipcRenderer.invoke('figma:status'),
  connectFigma: (token) => ipcRenderer.invoke('figma:connect', token),
  disconnectFigma: () => ipcRenderer.invoke('figma:disconnect'),
  scanFigmaProject: (projectId) => ipcRenderer.invoke('figma:scan-project', projectId),
  getFigmaProjectAssets: (projectId) => ipcRenderer.invoke('figma:project-assets', projectId),
  figmaScanNow: () => ipcRenderer.invoke('figma:scan-now'),

  // Fixed startup diagnostics; each signal accepts no arguments and fails open.
  reportRendererScriptEntered: () => {
    try { ipcRenderer.send('startup:renderer-script-entered'); } catch (_) {}
  },
  reportRendererInitEntered: () => {
    try { ipcRenderer.send('startup:renderer-init-entered'); } catch (_) {}
  },
  reportRendererStartupDataComplete: () => {
    try { ipcRenderer.send('startup:renderer-startup-data-complete'); } catch (_) {}
  },
  reportRendererStartupDataFailed: () => {
    try { ipcRenderer.send('startup:renderer-startup-data-failed'); } catch (_) {}
  },
  reportRendererFirstRenderComplete: () => {
    try { ipcRenderer.send('startup:renderer-first-render-complete'); } catch (_) {}
  },
  reportRendererFirstFrame: () => {
    try { ipcRenderer.send('startup:renderer-first-frame'); } catch (_) {}
  },

  // Events from main
  onFilesUpdated: (callback) => {
    ipcRenderer.on('files:updated', (event, data) => callback(data));
  },
  onProjectUpdated: (callback) => {
    ipcRenderer.on('project:updated', (event, data) => callback(data));
  },
  onExistingAssetsReview: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('existing-assets:review', listener);
    return () => ipcRenderer.removeListener('existing-assets:review', listener);
  },
  onNeedsSaveReview: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('needs-save:review', listener);
    return () => ipcRenderer.removeListener('needs-save:review', listener);
  },
  onPackageTrigger: (callback) => {
    ipcRenderer.on('package:trigger', (event, data) => callback(data));
  },
  onPendingFilesUpdated: (callback) => {
    ipcRenderer.on('files:pending', (event, data) => callback(data));
  },
  onFigmaAuthError: (callback) => {
    ipcRenderer.on('figma:auth-error', (event, data) => callback(data));
  },
  onFigmaScanStarted: (callback) => {
    ipcRenderer.on('figma:scan-started', (event, data) => callback(data));
  },
  onFigmaScanComplete: (callback) => {
    ipcRenderer.on('figma:scan-complete', (event, data) => callback(data));
  },
  onFigmaScanError: (callback) => {
    ipcRenderer.on('figma:scan-error', (event, data) => callback(data));
  },
  // Counts and times only: { projectId, phase, current, total, retryAt, timestamp }.
  onFigmaScanProgress: (callback) => {
    ipcRenderer.on('figma:scan-progress', (event, data) => callback(data));
  },
});

try {
  if (typeof ipcRenderer.send === 'function') ipcRenderer.send('startup:preload-bridge-exposed');
} catch (_) {}
