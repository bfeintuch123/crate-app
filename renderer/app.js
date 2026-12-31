try {
  if (typeof window !== 'undefined' && typeof window.crate?.reportRendererScriptEntered === 'function') {
    window.crate.reportRendererScriptEntered();
  }
} catch (_) {}

// ===== Constants =====
const MAX_PROJECTS = 7;
const PROJECT_CREATION_REQUEST_TIMEOUT_MS = 30000;
// With a Figma link, creation first waits for main's link check (at most
// 45 s; a nested layer's streamed read may wait 30 s for Figma's first byte),
// so the boundary is longer only then (PR-5, Bryant decision D-timeout).
const PROJECT_CREATION_FIGMA_REQUEST_TIMEOUT_MS = 60000;
const ADD_FILES_RENDER_RECONCILE_TIMEOUT_MS = 12000;
const PRESENTATION_FILE_EXTS = new Set(['.ppt', '.pptx', '.key']);
const PRIMARY_WORKING_FILE_EXTS = new Set([
  '.ai', '.psd', '.indd', '.idml', '.fig', '.sketch', '.xd',
  '.afdesign', '.afphoto', '.afpub', '.key', '.pptx', '.ppt', '.pxd',
]);
const DEFAULT_NAMING_TEMPLATE = '{Project}_{Date}';
const DEFAULT_PACKAGE_FOLDER_NAME = 'Untitled';
const MAX_PACKAGE_FOLDER_NAME_LENGTH = 180;
const UNSAFE_PACKAGE_FOLDER_CHARS = /[\x00-\x1f\x7f<>:"|?*\\/]/g;
const PACKAGE_OUTPUT_LAYOUT_MODES = Object.freeze({
  FLAT: 'flat',
  BY_EXTENSION: 'by-extension-v1',
});
const ASSET_WINDOW_THRESHOLD = 100;
const ASSET_REVIEW_ROW_HEIGHT = 58;
const ASSET_REVIEW_OVERSCAN = 6;
const ASSET_REVIEW_MOUNTED_ROW_LIMIT = 36;

// ===== State =====
let state = {
  projects: [],
  selectedProjectId: null,
  settings: {},
  usage: {},
  packageOutputPath: null,
  packageReviewToken: null,
  lastPackagedPath: null,
  pendingDeleteId: null,
  figmaScopeMode: 'current-page',
  figmaSectionExpanded: false,
  figmaScanInFlight: false,
  figmaScanStartedAt: null,
  // projectId -> latest figma:scan-progress payload (counts and times only).
  figmaScanProgress: {},
  // projectId -> true while an inline or Settings manual scan is running.
  figmaProjectScansInFlight: {},
  lastFigmaWarning: null,
  editFigmaProjectId: null,
  assetWorkspace: null,
  assetReviewOpen: false,
  assetReviewFilter: 'all',
  assetReviewQuery: '',
  assetReviewSelectedKey: null,
  assetReviewProjectId: null,
  assetReviewLogicalItems: {
    existing: [],
    added: [],
    missing: [],
  },
};

let rendererEventListenersBound = false;
let mainProcessListenersBound = false;
let windowActivityListenersBound = false;
let windowBlurred = false;
let deferredHiddenRefresh = null;
const deferredHiddenFigmaProgressIds = new Set();
const hiddenAssetWindowFlushers = new Set();
const figmaInlineScanOwners = new Set();
let packageReviewOpener = null;
let packageReviewConfirmationInFlight = false;
let packageDestinationPicker = null;
let packageReviewConfirmationId = 0;
let upgradeModalOpener = null;
let existingAssetsDecisionRequest = null;
let existingAssetsModalProjectId = null;
let existingAssetsModalSelectionEpoch = null;
let existingAssetsDecisionOpener = null;
let fileWorkspaceRenderRequestId = 0;
let assetWorkspaceRequestGeneration = 0;
let assetWorkspaceRequestId = 0;
let assetWorkspaceLoadedRequestId = 0;
let workingSourceRecoveryOwner = null;
let assetWorkspaceProjectSnapshot = null;
let assetReviewBatchProjection = null;
const displayOnlyAssetWorkspaces = new WeakSet();
let displayOnlyAssetWorkspaceProvenance = null;
// Display receipt only; never grants selection, subscription or package authority.
let watchCoveragePresentation = null;
let packageReviewRequestId = 0;
let packageReviewModalProjectId = null;
let packageReviewModalSelectionEpoch = null;
let packageReviewModalRequestId = null;
let packageReviewModalSessionId = null;
let packageReviewContents = null;
let projectSelectionEpoch = 0;
let projectSelectionIntentEpoch = 0;
let tabNavigationEpoch = 0;
let projectRefreshInFlight = null;
let projectRefreshGeneration = 0;
const fileRefreshRevisions = new Map();
let pendingProjectRefreshIds = new Set();
let projectRefreshFollowUp = null;
const rendererActionsInFlight = new Set();
// A1 selection contract: frozen 444e v1. Intent is not package readiness.
const workingSourceActions = new Map();
let activeAddFilesOperation = null;
const BLOCKING_MODAL_IDS = [
  'modal-existing-assets',
  'modal-package',
  'modal-success',
  'modal-progress',
  'modal-upgrade',
  'modal-delete-confirm',
  'modal-edit-figma-link',
  'modal-clear-all',
  'modal-v2-results',
];
let activeModalLease = null;
let modalLeaseSequence = 0;
let notificationPackageTriggerInFlight = false;
let notificationPackageTriggerId = 0;
let existingAssetsModalSessionId = null;

function getVisibleBlockingModalIds() {
  return BLOCKING_MODAL_IDS.filter(id => {
    const modal = $(`#${id}`);
    return modal && !modal.classList.contains('hidden');
  });
}

function hasModalInteraction() {
  return Boolean(activeModalLease) || getVisibleBlockingModalIds().length > 0;
}

function claimModalLease(id, { replaceVisible = false } = {}) {
  if (!BLOCKING_MODAL_IDS.includes(id)) return null;
  if (activeModalLease && activeModalLease.id !== id) {
    const leasedModal = $(`#${activeModalLease.id}`);
    if (!leasedModal || leasedModal.classList.contains('hidden')) activeModalLease = null;
  }
  if (activeModalLease && activeModalLease.id !== id) return null;
  if (activeModalLease && activeModalLease.id === id) {
    const leasedModal = $(`#${id}`);
    // A visible modal already owns this ID.  A second open attempt must not
    // share its session or later release the visible modal's authority.
    if (leasedModal && !leasedModal.classList.contains('hidden')) {
      if (!replaceVisible) return null;
      activeModalLease = null;
    }
    else activeModalLease = null;
  }
  const visibleOtherModal = getVisibleBlockingModalIds().some(visibleId => visibleId !== id);
  if (visibleOtherModal) return null;
  if (!activeModalLease) activeModalLease = { id, sessionId: ++modalLeaseSequence };
  return activeModalLease;
}

function isCurrentModalLease(id, sessionId) {
  return Boolean(activeModalLease && activeModalLease.id === id && activeModalLease.sessionId === sessionId);
}

function releaseModalLease(id, sessionId = null) {
  if (!activeModalLease || activeModalLease.id !== id) return;
  if (sessionId !== null && activeModalLease.sessionId !== sessionId) return;
  activeModalLease = null;
}

function redactRendererPrivatePaths(value) {
  // Delimiters and line breaks may appear in filenames, so redact the value tail.
  return String(value).replace(
    /["'`]?(?:\/Users|\/Volumes|\/private\/(?:tmp|var)|\/tmp|\/var)\/[\s\S]*/i,
    '[redacted-path]'
  );
}

function redactRendererCredentialText(value) {
  return String(value)
    .replace(/(["'])[^"'\\\r\n]*(?:token|secret|authorization|authentication|bearer|cookie|auth|password|credential|signature|api[_-]?key)[^"'\\\r\n]*\1\s*:\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')/gi, '[redacted-credential]')
    .replace(/\b(?:Authorization|X-Figma-Token|Cookie|Set-Cookie)\b(?:\s*[:=]\s*|\s+)[^\r\n]*/gi, '[redacted-credential]')
    .replace(/\b[A-Za-z0-9._-]*(?:token|secret|authorization|authentication|bearer|cookie|auth|password|credential|signature|api[_-]?key)[A-Za-z0-9._-]*\b\s*[:=]\s*[^,;)}\]\r\n]+/gi, '[redacted-credential]')
    .replace(/\bBearer\s+[^\r\n]*/gi, '[redacted-credential]')
    .replace(/[A-Za-z0-9._-]*(token|secret|authorization|bearer|cookie|auth|password|credential|signature)[A-Za-z0-9._-]*/gi, '[redacted-sensitive]');
}

// Lightweight Figma URL validator — must match the patterns the main process accepts.
const FIGMA_URL_PATTERN = /(?:(?:https?:\/\/)?(?:www\.|embed\.)?figma\.com\/(?:file|design|proto)\/|figma:\/\/(?:file|design|proto)\/)([a-zA-Z0-9_-]+)/i;
const FIGMA_OPEN_URL_PATTERN = /figma:\/\/open\?/i;
const FIGMA_FILE_KEY_PARAM_PATTERN = /[?&#](?:file-key|fileKey|file_key|file-id|fileId|file_id)=([a-zA-Z0-9_-]+)/i;
const FIGMA_PACKAGE_TRANSFER_ERROR_MESSAGE = 'Crate could not securely retrieve all Figma assets. No package was written. Try again.';
const FIGMA_FAILURE_CATEGORIES = new Set([
  'connection',
  'rate-limited',
  'file-access',
  'too-large',
  'figma-busy',
  'figma-changed',
  'scope',
  'unknown',
  'informational',
]);
const FIGMA_SCAN_STATUS_BADGES = Object.freeze({
  ready: { label: 'Ready', className: 'protected figma-scan-ready', title: 'Figma file read and every image returned' },
  incomplete: { label: 'Incomplete', className: 'recovery figma-scan-incomplete', title: 'Figma did not return every image. Do not package yet.' },
  blocked: { label: 'Blocked', className: 'recovery figma-scan-blocked', title: 'Crate could not read this Figma file. See the Figma note for this project.' },
  scanning: { label: 'Scanning', className: 'protected figma-scan-scanning', title: 'Crate is reading this Figma file' },
  pending: { label: 'Not scanned', className: 'protected figma-scan-pending', title: 'Crate has no verified scan of this Figma file. Use Scan Now in Settings to read it.' },
  waiting: { label: 'Changed', className: 'protected figma-scan-waiting', title: 'This Figma file changed. Use Scan Now in Settings to read it.' },
});
// PR-7 round 5c (Bryant): a version check Figma refused at connect.  Main
// stores this note on the file's row and marks its workspace entry with the
// fixed value 'version-not-checked'; these texts replace the shared
// "changed" ones for that case only.  Route B r2 (F2, approved by Bryant):
// the note names Settings; the note older versions stored is still read as
// this note.
const FIGMA_VERSION_CHECK_REFUSED_NOTE = "Crate couldn't check this file's version. Use Scan Now in Settings to read it.";
const FIGMA_VERSION_CHECK_REFUSED_LEGACY_NOTE = "Crate couldn't check this file's version. Use Scan Now to read it.";
// Route B r2 (copy A, B, C, F2, approved by Bryant): Settings' Scan Now
// skips a project that is not watching, so on such a project the Figma
// texts say how to read the file from there.  The stored texts stay the
// watching ones; the paused ones are chosen when they are shown, so a row
// stored before a pause (or by an older version) shows the right text.
const FIGMA_PAUSED_READ_ACTION = 'Package the project, or click Start Watching and use Scan Now in Settings.';
const FIGMA_VERSION_CHECK_REFUSED_PAUSED_NOTE = `Crate couldn't check this file's version. ${FIGMA_PAUSED_READ_ACTION}`;
const FIGMA_VERSION_NOT_CHECKED_BADGE = Object.freeze({
  label: 'Version not checked',
  className: 'protected figma-scan-waiting',
  title: FIGMA_VERSION_CHECK_REFUSED_NOTE,
});
// Route B r2 (C2, approved by Bryant): Crate no longer reads a changed file
// by itself, so the "Changed" tooltip points to Scan Now.
const FIGMA_CHANGED_WATCHING_TITLE = 'This Figma file changed. Use Scan Now in Settings to read it.';
const FIGMA_CHANGED_PAUSED_TITLE = `This Figma file changed. ${FIGMA_PAUSED_READ_ACTION}`;
const FIGMA_NOT_SCANNED_PAUSED_TITLE = `Crate has no verified scan of this Figma file. ${FIGMA_PAUSED_READ_ACTION}`;
function isFigmaProjectNotWatching(project) {
  return !!project && typeof project === 'object' && typeof project.status === 'string' && project.status !== 'watching';
}
function getFigmaSourceStatusBadge(file, project = null) {
  if (!file || !FIGMA_SCAN_STATUS_BADGES[file.figmaScanStatus]) return null;
  const paused = isFigmaProjectNotWatching(project);
  if (file.figmaScanStatus === 'waiting' && file.figmaScanNote === 'version-not-checked') {
    return paused ? { ...FIGMA_VERSION_NOT_CHECKED_BADGE, title: FIGMA_VERSION_CHECK_REFUSED_PAUSED_NOTE } : FIGMA_VERSION_NOT_CHECKED_BADGE;
  }
  if (file.figmaScanStatus === 'waiting') {
    return { ...FIGMA_SCAN_STATUS_BADGES.waiting, title: paused ? FIGMA_CHANGED_PAUSED_TITLE : FIGMA_CHANGED_WATCHING_TITLE };
  }
  if (file.figmaScanStatus === 'pending' && paused) {
    return { ...FIGMA_SCAN_STATUS_BADGES.pending, title: FIGMA_NOT_SCANNED_PAUSED_TITLE };
  }
  return FIGMA_SCAN_STATUS_BADGES[file.figmaScanStatus];
}
// A clickable "Changed" or "Not scanned" badge reads the file itself, so its
// tooltip names that label rather than Scan Now in Settings.
const FIGMA_CHANGED_ACTIONABLE_TITLE = 'This Figma file changed. Click Changed to read it.';
const FIGMA_NOT_SCANNED_ACTIONABLE_TITLE = 'Crate has no verified scan of this Figma file. Click Not scanned to read it.';
function getFigmaActionableBadgeTitle(file, badge) {
  if (file && file.figmaScanStatus === 'waiting') return FIGMA_CHANGED_ACTIONABLE_TITLE;
  if (file && file.figmaScanStatus === 'pending') return FIGMA_NOT_SCANNED_ACTIONABLE_TITLE;
  return badge && badge.title ? badge.title : '';
}
function isFigmaSourceBadgeActionable(file, project) {
  return !!file &&
    file.virtualFigmaSource === true &&
    ((file.figmaScanStatus === 'waiting' && file.figmaScanNote !== 'version-not-checked') ||
      file.figmaScanStatus === 'pending') &&
    !!project &&
    typeof project.id === 'string' &&
    project.id.length > 0 &&
    project.status === 'watching' &&
    typeof window !== 'undefined' &&
    typeof window.crate?.scanFigmaProject === 'function';
}
function isFigmaVersionNotCheckedNote(warning) {
  const text = typeof warning === 'string' ? warning.trim() : '';
  return text === FIGMA_VERSION_CHECK_REFUSED_NOTE ||
    text === FIGMA_VERSION_CHECK_REFUSED_LEGACY_NOTE ||
    text === FIGMA_VERSION_CHECK_REFUSED_PAUSED_NOTE;
}
// Route B r2 (C4, approved by Bryant): the row text of a Figma file Crate
// has never read (with or without the capped-seat or capped-plan suffix).
// B (approved): on a project that is not watching, the same row starts with
// the paused prefix; the suffix is kept.
const FIGMA_NEVER_READ_NOTE_PREFIX = 'Use Scan Now in Settings to read this Figma file';
const FIGMA_NEVER_READ_PAUSED_PREFIX = 'To read this Figma file, package the project, or click Start Watching and use Scan Now in Settings';
function isFigmaNeverReadNote(warning) {
  const text = typeof warning === 'string' ? warning.trim() : '';
  return text.startsWith(FIGMA_NEVER_READ_NOTE_PREFIX) || text.startsWith(FIGMA_NEVER_READ_PAUSED_PREFIX);
}
// C (approved): a busy or timed-out read is not tried again by itself.  The
// saved message says to use Scan Now; an older saved message still promises
// the next scan and is shown with the Scan Now sentence.
const FIGMA_RETRY_LEGACY_SENTENCE = 'Crate will try again on the next scan.';
const FIGMA_RETRY_WATCHING_SENTENCE = 'Use Scan Now in Settings to try again.';
const FIGMA_RETRY_PAUSED_SENTENCE = 'To try again, package the project, or click Start Watching and use Scan Now in Settings.';
const FIGMA_RETRY_CARD_LINE = 'If it keeps failing, check the Figma link.';
// The stored note of a file Crate saw change and did not read.  Where that
// file's "Changed" label is in view and can be clicked (a watching project's
// Current Project card, the file shown as Changed), the note names the label
// instead of Scan Now in Settings; the stored text is not changed.
const FIGMA_UPDATED_NOTE_PREFIX = 'Figma file updated. Use Scan Now in Settings to read it';
const FIGMA_UPDATED_ACTIONABLE_PREFIX = 'Figma file updated. Click Changed to read it';
function isFigmaUpdatedNoteOnActionableChanged(message, project) {
  if (!message.startsWith(FIGMA_UPDATED_NOTE_PREFIX)) return false;
  if (!project || typeof project.id !== 'string' || !project.id || project.status !== 'watching') return false;
  if (typeof window === 'undefined' || typeof window.crate?.scanFigmaProject !== 'function') return false;
  const rows = Array.isArray(project.figmaSession?.trackedFiles) ? project.figmaSession.trackedFiles : [];
  // As main's "Changed" (waiting) status: a deferred read of a file read
  // before, with no failed read, lost connection or rate limit.
  return rows.some(row => !!row && typeof row.warning === 'string' && row.warning.trim() === message &&
    (row.readDeferredReason === 'low-seat' || row.readDeferredReason === 'paced') &&
    row.fileFetchStatus === 'success' &&
    row.failureCategory !== 'connection' && row.failureCategory !== 'rate-limited');
}
// A project's stored Figma note as it is shown for that project.
function getFigmaProjectWarningText(warning, project = null, { changedLabelInView = false } = {}) {
  const message = typeof warning === 'string' ? warning.trim() : '';
  if (!message) return '';
  if (changedLabelInView && isFigmaUpdatedNoteOnActionableChanged(message, project)) {
    return `${FIGMA_UPDATED_ACTIONABLE_PREFIX}${message.slice(FIGMA_UPDATED_NOTE_PREFIX.length)}`;
  }
  const paused = isFigmaProjectNotWatching(project);
  if (isFigmaVersionNotCheckedNote(message)) {
    return paused ? FIGMA_VERSION_CHECK_REFUSED_PAUSED_NOTE : FIGMA_VERSION_CHECK_REFUSED_NOTE;
  }
  if (message.startsWith(FIGMA_NEVER_READ_NOTE_PREFIX)) {
    return paused ? `${FIGMA_NEVER_READ_PAUSED_PREFIX}${message.slice(FIGMA_NEVER_READ_NOTE_PREFIX.length)}` : message;
  }
  const current = message.replace(FIGMA_RETRY_LEGACY_SENTENCE, FIGMA_RETRY_WATCHING_SENTENCE);
  return paused ? current.replace(FIGMA_RETRY_WATCHING_SENTENCE, FIGMA_RETRY_PAUSED_SENTENCE) : current;
}
// Row text for a figma:scan-progress payload (plan PR-5.5).  The payload has
// counts and times only; a wait that has passed shows nothing.
function getFigmaScanProgressText(progress, now = Date.now()) {
  if (!progress || typeof progress !== 'object') return '';
  const formatCount = value => Number(value).toLocaleString();
  switch (progress.phase) {
    case 'reading':
      return 'Reading Figma file\u2026';
    case 'links': {
      const count = progress.current;
      if (!Number.isSafeInteger(count) || count <= 0) return 'Getting image links…';
      return 'Getting links for ' + formatCount(count) + (count === 1 ? ' image reference…' : ' image references…');
    }
    case 'exporting':
    case 'transferring': {
      // Package counts completed files, including cache hits. Importing
      // names the item about to start using its zero-based index.
      const { current, total } = progress;
      const waiting = progress.phase === 'exporting';
      if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(current) || current < 0 || current > total) {
        return waiting ? 'Waiting for exports…' : 'Getting Figma files…';
      }
      if (waiting) return `Waiting for exports · ${formatCount(current)}/${formatCount(total)} fetched`;
      return `Retrieved ${formatCount(current)} of ${formatCount(total)} ${total === 1 ? 'file' : 'files'}`;
    }
    case 'importing': {
      const total = Number.isSafeInteger(progress.total) && progress.total > 0 ? progress.total : null;
      if (!total) return 'Importing Figma assets\u2026';
      const current = Number.isSafeInteger(progress.current) && progress.current >= 0 ? progress.current : 0;
      return `Importing ${formatCount(Math.min(total, current + 1))} of ${formatCount(total)}`;
    }
    case 'waiting': {
      if (!Number.isSafeInteger(progress.retryAt) || progress.retryAt <= now) return '';
      // A wait that ends on another day shows the date too (Fable F4).
      const end = new Date(progress.retryAt);
      const sameDay = end.toDateString() === new Date(now).toDateString();
      const time = sameDay
        ? end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : end.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      return `Waiting for Figma until ${time}`;
    }
    default:
      return '';
  }
}

const FIGMA_SCOPE_FAILURE_STATUS_REASONS = new Set([
  'figma-current-page-no-page-or-node-param',
  'figma-current-page-requested-page-not-found',
  'figma-current-page-requested-node-not-found',
  'figma-current-page-prototype-link-file-fetch-failed',
]);
function isValidFigmaUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const candidates = [trimmed];
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded && decoded !== trimmed) candidates.push(decoded);
  } catch (e) {
    // Keep the raw URL for validation.
  }
  return candidates.some(candidate => (
    FIGMA_URL_PATTERN.test(candidate) ||
    (FIGMA_OPEN_URL_PATTERN.test(candidate) && FIGMA_FILE_KEY_PARAM_PATTERN.test(candidate))
  ));
}

function getFigmaLinkErrorMessage(error) {
  switch (error) {
    case 'invalid_figma_url':
      return 'Crate could not read that Figma URL. Please double-check and try again.';
    case 'figma_not_connected':
      return 'Reconnect Figma in Settings before linking a Figma file.';
    case 'figma_invalid_token':
      return 'Reconnect Figma in Settings, then try again.';
    case 'figma_rate_limited':
      return 'Figma is temporarily limiting requests. Wait for the cooldown, then try again.';
    case 'figma_file_unavailable':
      return 'Check access or replace the Figma link, then try again.';
    case 'figma_scope_unresolved':
      return 'Use the exact Figma page or selected layer link, or replace the Figma link, then try again.';
    case 'figma_verification_failed':
      return 'Crate could not verify that Figma link. Check your connection and try again.';
    case 'figma_slow_response':
      return 'Figma is slow to answer for this file. Try again in a moment.';
    default:
      return '';
  }
}

function sanitizeRendererLogText(value) {
  let text = '';
  if (value instanceof Error) {
    text = value.message || '';
  } else if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch (e) {
      text = String(value);
    }
  }

  return redactRendererPrivatePaths(
    redactRendererCredentialText(
      text.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    )
  );
}

function sanitizeRendererSourceName(value) {
  if (typeof value !== 'string') return null;
  const safe = value.trim();
  if (!safe || /[\\/]/.test(safe) || /^[a-z][a-z0-9+.-]*:/i.test(safe)) return null;
  return safe.slice(0, 120);
}

function logRendererError(scope, error) {
  console.error(`[renderer] ${scope}:`, sanitizeRendererLogText(error));
}

function getFileExtension(file) {
  if (!file || file.bytesDeferred === true) return '';

  const ext = typeof file.ext === 'string' ? file.ext.trim().toLowerCase() : '';
  if (ext) return ext.startsWith('.') ? ext : `.${ext}`;

  const source = typeof file.name === 'string' && file.name
    ? file.name
    : (typeof file.path === 'string' ? file.path : '');
  const match = source.toLowerCase().match(/(\.[^./\\]+)$/);
  return match ? match[1] : '';
}

function isPresentationWorkflow(project) {
  if (!project) return false;
  if (project.type === 'presentation') return true;
  return (project.files || []).some(file => PRESENTATION_FILE_EXTS.has(getFileExtension(file)));
}

function sanitizePackageFolderName(rawName, fallbackName = DEFAULT_PACKAGE_FOLDER_NAME) {
  let fallback = `${fallbackName || DEFAULT_PACKAGE_FOLDER_NAME}`
    .replace(UNSAFE_PACKAGE_FOLDER_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!fallback || fallback === '.' || fallback === '..') fallback = DEFAULT_PACKAGE_FOLDER_NAME;

  let name = `${rawName || ''}`
    .replace(UNSAFE_PACKAGE_FOLDER_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (name.startsWith('..')) name = name.replace(/^\.+/, '').trim();
  if (!name || name === '.' || name === '..') name = fallback;
  if (name.length > MAX_PACKAGE_FOLDER_NAME_LENGTH) {
    name = name.slice(0, MAX_PACKAGE_FOLDER_NAME_LENGTH).trim();
  }
  return name || fallback;
}

function sanitizeNamingTemplate(rawTemplate) {
  return sanitizePackageFolderName(rawTemplate, DEFAULT_NAMING_TEMPLATE);
}

// ===== DOM Helpers =====
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

function isTabActive(tabName) {
  const normalizedTab = tabName === 'files' ? 'current-project' : tabName;
  return $(`#tab-${normalizedTab}`)?.classList.contains('active') === true;
}

const mountedRows = new WeakMap();

function mountedRow(list, key) {
  const row = mountedRows.get(list)?.get(key);
  return row?.parentElement === list ? row : null;
}

function getRendererViewState() {
  const scroller = $('.app-content');
  const activeElement = document.activeElement;
  const activeRow = activeElement?.closest?.('[data-render-key]');
  const activeChoice = activeElement?.closest?.('.working-file-choice');
  const focusContext = [accountWorkspaceEpoch, projectSelectionEpoch, tabNavigationEpoch, state.assetReviewOpen,
    assetWorkspaceRequestId, assetWorkspaceRequestGeneration, modalLeaseSequence, packageReviewRequestId];
  const assetScrollTops = {};
  for (const id of ['existing-assets-list', 'added-assets-list', 'pending-file-list']) {
    const list = $(`#${id}`);
    if (list && Number.isFinite(list.scrollTop)) assetScrollTops[id] = list.scrollTop;
  }
  return {
    assetReviewProjectId: state.assetReviewProjectId,
    scrollTop: scroller && Number.isFinite(scroller.scrollTop) ? scroller.scrollTop : null,
    assetScrollTops,
    activeElement,
    activeId: activeElement?.id || null,
    activeRenderKey: activeRow?.dataset?.renderKey || null,
    activeSurface: activeRow?.parentElement,
    activeClassName: activeElement?.className || null,
    focusContext,
    workingChoiceFocus: activeChoice?.dataset.choiceId && activeRow?.dataset.workingSourceIdentity ? {
      surface: activeRow.parentElement,
      source: activeRow.dataset.workingSourceIdentity,
      choiceId: activeChoice.dataset.choiceId,
      unique: mountedRow(activeRow.parentElement, activeRow.dataset.renderKey) === activeRow,
      context: focusContext,
    } : null,
    watchFocus: activeElement?.matches?.('.working-source-watch-summary') && activeRow ? {
      surface: activeRow.parentElement,
      key: activeRow.dataset.renderKey,
      unique: mountedRow(activeRow.parentElement, activeRow.dataset.renderKey) === activeRow,
      context: focusContext,
    } : null,
  };
}

function findRendererFocusTarget(viewState) {
  if (!viewState) return null;
  const activeElement = viewState.activeElement;
  if (viewState.workingChoiceFocus) {
    const { surface, source, choiceId, context, unique } = viewState.workingChoiceFocus;
    const currentContext = [accountWorkspaceEpoch, projectSelectionEpoch, tabNavigationEpoch, state.assetReviewOpen,
      assetWorkspaceRequestId, assetWorkspaceRequestGeneration, modalLeaseSequence, packageReviewRequestId];
    if (!unique || !surface?.isConnected || context.some((value, index) => value !== currentContext[index]) ||
        (document.activeElement !== activeElement && document.activeElement !== document.body)) return null;
    const row = mountedRow(surface, `visual:${source}`);
    if (!row || row.closest('.hidden') || row.closest('.filtered-out')) return null;
    const card = row.querySelector('.working-file-choice');
    // A removed decision may return to its source row. A different decision
    // must not inherit the old choice's focus, even for the same source.
    if (!card) return row;
    if (card.dataset.choiceId !== choiceId) return null;
    return card.querySelector('.working-file-choice-question');
  }
  if (viewState.watchFocus) {
    const { surface, key, context, unique } = viewState.watchFocus;
    const currentContext = [accountWorkspaceEpoch, projectSelectionEpoch, tabNavigationEpoch, state.assetReviewOpen,
      assetWorkspaceRequestId, assetWorkspaceRequestGeneration, modalLeaseSequence, packageReviewRequestId];
    if (!unique || !surface?.isConnected || context.some((value, index) => value !== currentContext[index]) ||
        (document.activeElement !== activeElement && document.activeElement !== document.body)) return null;
    // The same source appears on both surfaces. Never cross surfaces or guess
    // between duplicate identities when a refresh replaces the focused row.
    const summary = mountedRow(surface, key)?.querySelector('.working-source-watch-summary');
    return summary?.isConnected && !summary.closest('.hidden') && !summary.closest('.filtered-out') ? summary : null;
  }
  if (activeElement?.isConnected) return activeElement;
  if (viewState.activeId) {
    const element = $(`#${viewState.activeId}`);
    if (element) return element;
  }
  if (!viewState.activeRenderKey) return null;
  const row = mountedRow(viewState.activeSurface, viewState.activeRenderKey);
  if (!row?.isConnected || row.closest('.hidden') || row.closest('.filtered-out')) return null;
  if (viewState.activeClassName) {
    const matchingChild = row.querySelector(`.${String(viewState.activeClassName).split(/\s+/u)[0]}`);
    if (matchingChild) return matchingChild;
  }
  return row;
}

function restoreRendererViewState(viewState) {
  if (!viewState) return;
  if (viewState.assetReviewProjectId !== state.assetReviewProjectId ||
      viewState.focusContext[0] !== accountWorkspaceEpoch || viewState.focusContext[1] !== projectSelectionEpoch ||
      viewState.focusContext[2] !== tabNavigationEpoch) return;
  const scroller = $('.app-content');
  if (scroller && viewState.scrollTop !== null) scroller.scrollTop = viewState.scrollTop;
  for (const [id, scrollTop] of Object.entries(viewState.assetScrollTops || {})) {
    const list = $(`#${id}`);
    if (list && Number.isFinite(scrollTop)) list.scrollTop = scrollTop;
  }
  const focusTarget = findRendererFocusTarget(viewState);
  if (focusTarget && typeof focusTarget.focus === 'function' && !hasModalInteraction()) {
    focusTarget.focus({ preventScroll: true });
  }
}

const rendererFallbackItemKeys = new WeakMap();
let rendererFallbackItemSequence = 0;

function getRendererItemKey(item, index = 0) {
  if (!item || typeof item !== 'object') return `item:${index}`;
  const identity = getFileVisualIdentity(item);
  if (identity) return `visual:${identity}`;
  if (item.fileId) return `file-id:${item.fileId}`;
  if (item.captureId) return `capture-id:${item.captureId}`;
  if (item.captureSessionId) return `capture:${item.captureSessionId}`;
  // A record without an authoritative ID keeps its object identity through
  // filtering and scrolling. A replacement snapshot gets a fresh key: neither
  // its display name nor its position can prove it is the previous record.
  if (!rendererFallbackItemKeys.has(item)) {
    rendererFallbackItemKeys.set(item, `record:${++rendererFallbackItemSequence}`);
  }
  return rendererFallbackItemKeys.get(item);
}

function getRendererItemSignature(item, lookup = {}) {
  const project = 'project' in lookup ? lookup.project : state.projects.find(item => item.id === state.selectedProjectId);
  if (!item || typeof item !== 'object') return '';
  if (item.id) {
    return JSON.stringify({
      id: item.id,
      name: item.name || '',
      status: item.status || '',
      packagedAt: item.packagedAt || null,
      fileCount: Array.isArray(item.files) ? item.files.length : 0,
      excludedCount: Array.isArray(item.excludedAssetKeys) ? item.excludedAssetKeys.length : 0,
      statusLabel: getStatusLabel(item),
    });
  }
  return JSON.stringify({
    name: item.name || '',
    ext: item.ext || '',
    bytesDeferred: item.bytesDeferred === true,
    figmaAssetUnavailable: item.figmaAssetUnavailable === true,
    appFamily: item.appFamily || '',
    sourceName: sanitizeRendererSourceName(item.sourceName) || '',
    assetOrigin: item.assetOrigin || '',
    projectRole: item.projectRole || '',
    protectedSource: item.protectedSource === true,
    sourceRecoveryAllowed: item.sourceRecoveryAllowed === true,
    excluded: item.excluded === true,
    excludedPending: item.excludedPending === true,
    currentWorkingSources: item.currentWorkingSources,
    sourceSelection: item.sourceSelection,
    workingFileChoice: getWorkingFileChoiceForSource(project, item, lookup),
    choiceBusy: !!workingFileChoiceOwner,
    selectionRevision: item.selectionRevision,
    selectionReason: item.selectionReason,
    selectionRecovery: item.selectionRecovery,
    // Recovery controls belong to the current authoritative presentation.
    recoveryPresentation: item.sourceSelection === 'invalid'
      ? [assetWorkspaceLoadedRequestId, accountWorkspaceEpoch, projectSelectionEpoch, tabNavigationEpoch, modalLeaseSequence, packageReviewRequestId] : null,
    included: item.included,
    includedAsDependency: item.includedAsDependency,
    effectiveRole: item.effectiveRole,
    verificationStatus: item.verificationStatus,
    verificationRequired: item.verificationRequired,
    watchCoverage: getWorkingSourceWatchPresentation(project, item, lookup),
    requiredBy: item.requiredBy,
    selectionBusy: isWorkingSourceActionPending(getFileVisualIdentity(item)),
    recoveryBusy: item.sourceSelection === 'invalid' && !!workingSourceRecoveryOwner,
    selectionUnavailable: item.selectionUnavailable === true,
    embedded: item.embedded === true,
    linked: item.linked === true,
    captureState: item.captureState || '',
    visualIdentity: getFileVisualIdentity(item) || '',
    visualRevision: getFileVisualRevision(item) || '',
    // Route B r2 (copy A, C2, F2): a Figma source's tooltip depends on
    // whether its project is watching, so a pause or Start Watching rebuilds
    // the row.
    figmaProjectNotWatching: item.virtualFigmaSource === true
      ? isFigmaProjectNotWatching(project)
      : null,
    figmaScanActionable: item.virtualFigmaSource === true
      ? isFigmaSourceBadgeActionable(item, project)
      : null,
  });
}

function reconcileKeyedList(list, items, build, keyForItem = getRendererItemKey) {
  if (!list) return;
  const existing = mountedRows.get(list) || uniqueIndex(Array.from(list.children || []), row => row.dataset?.renderKey);
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  const lookup = { project };
  const retained = new Set();
  const byKey = new Map();
  const windowState = list.__workingWindow || list.__assetReviewVirtualState;
  const nextItems = Array.isArray(items) ? items : [];
  const nextKeys = nextItems.map(keyForItem);
  const keyCounts = new Map();
  for (const key of nextKeys) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
  nextItems.forEach((item, index) => {
    const key = nextKeys[index];
    const unique = keyCounts.get(key) === 1 && windowState?.positions?.get(key) !== null;
    let child = unique ? existing.get(key) : null;
    if (child?.parentElement !== list) child = null;
    const signature = getRendererItemSignature(item, lookup);
    if (!child || child.dataset.renderSignature !== signature) {
      const previousDisclosure = child?.querySelector('.working-source-watch');
      child = build(item, index, lookup);
      const nextDisclosure = child.querySelector('.working-source-watch');
      if (previousDisclosure && nextDisclosure) nextDisclosure.open = previousDisclosure.open;
      child.dataset.renderKey = key;
      child.dataset.renderSignature = signature;
    }
    if (unique) byKey.set(key, child);
    retained.add(child);
    const current = list.children[index];
    if (current !== child) {
      if (typeof list.insertBefore === 'function') list.insertBefore(child, current || null);
      else list.appendChild(child);
    }
  });
  mountedRows.set(list, byKey);
  for (const child of Array.from(list.children || [])) {
    if (retained.has(child)) continue;
    const nested = child.querySelector?.('.working-source-assets');
    if (nested) resetVirtualAssetList(nested);
    if (typeof list.removeChild === 'function') list.removeChild(child);
    else {
      const index = Array.from(list.children || []).indexOf(child);
      if (index >= 0) list.children.splice(index, 1);
    }
  }
}

function getAssetReviewSearchText(file) {
  const sourceName = sanitizeRendererSourceName(file?.sourceName) || '';
  return `${file?.name || ''} ${file?.ext || ''} ${file?.appFamily || ''} ${sourceName}`.toLowerCase();
}

function isDocumentHidden() {
  return typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden');
}

function clearDeferredHiddenRefresh() {
  deferredHiddenRefresh = null;
  deferredHiddenFigmaProgressIds.clear();
}

function syncWindowActivityClasses() {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root || !root.classList || typeof root.classList.toggle !== 'function') return;
  root.classList.toggle('crate-window-hidden', isDocumentHidden());
  root.classList.toggle('crate-window-inactive', windowBlurred);
}

function queueDeferredHiddenRefresh(projectId, { fileEvent = false, revisioned = false, revision = null } = {}) {
  if (!deferredHiddenRefresh ||
      deferredHiddenRefresh.accountWorkspaceEpoch !== accountWorkspaceEpoch ||
      deferredHiddenRefresh.projectListReadEpoch !== projectListReadEpoch) {
    deferredHiddenRefresh = {
      projectIds: new Set(),
      filesOnly: fileEvent,
      revisioned: revisioned,
      pendingRevisions: new Map(),
      accountWorkspaceEpoch,
      projectListReadEpoch,
    };
  }
  if (projectId) deferredHiddenRefresh.projectIds.add(projectId);
  if (!fileEvent) deferredHiddenRefresh.filesOnly = false;
  if (revisioned) deferredHiddenRefresh.revisioned = true;
  if (projectId && revisioned && Number.isSafeInteger(revision) && revision > 0) {
    const prev = deferredHiddenRefresh.pendingRevisions.get(projectId);
    const currentAccountRevision = accountStatus.revision;
    if (!prev || prev.accountRevision !== currentAccountRevision || revision > prev.revision) {
      deferredHiddenRefresh.pendingRevisions.set(projectId, {
        accountRevision: currentAccountRevision,
        revision,
      });
    }
  }
}

function flushDeferredHiddenRefresh() {
  if (isDocumentHidden()) return null;
  if (deferredHiddenFigmaProgressIds.size > 0) {
    const progressIds = [...deferredHiddenFigmaProgressIds];
    deferredHiddenFigmaProgressIds.clear();
    for (const id of progressIds) updateFigmaScanProgressRows(id);
  }
  if (hiddenAssetWindowFlushers.size > 0) {
    for (const flushWindow of [...hiddenAssetWindowFlushers]) flushWindow();
  }
  const pending = deferredHiddenRefresh;
  deferredHiddenRefresh = null;
  if (!pending) return null;
  if (
    pending.accountWorkspaceEpoch !== accountWorkspaceEpoch ||
    pending.projectListReadEpoch !== projectListReadEpoch ||
    accountStatus.canUseWorkspace === false
  ) {
    return null;
  }

  const recordedEntries = [];
  const currentAccountRevision = accountStatus.revision;
  for (const [projectId, pendingEntry] of pending.pendingRevisions) {
    if (!pendingEntry || pendingEntry.accountRevision !== currentAccountRevision) continue;
    const { revision } = pendingEntry;
    const last = fileRefreshRevisions.get(projectId);
    if (last && last.accountRevision === currentAccountRevision && last.revision >= revision) continue;
    const entry = { accountRevision: currentAccountRevision, revision };
    fileRefreshRevisions.set(projectId, entry);
    recordedEntries.push([projectId, entry]);
  }

  let refreshPromise;
  if (pending.projectIds.size === 1 && pending.filesOnly) {
    const [onlyProjectId] = pending.projectIds;
    refreshPromise = refreshProjectState(onlyProjectId, {
      fileEvent: true,
      revisioned: pending.revisioned || !!projectRefreshInFlight,
    });
  } else {
    for (const id of pending.projectIds) pendingProjectRefreshIds.add(id);
    refreshPromise = refreshProjectState(undefined, {
      fileEvent: pending.filesOnly,
      revisioned: pending.revisioned || !!projectRefreshInFlight,
    });
  }

  if (recordedEntries.length > 0 && refreshPromise && typeof refreshPromise.then === 'function') {
    refreshPromise.then(applied => {
      if (applied) return;
      for (const [projectId, entry] of recordedEntries) {
        if (fileRefreshRevisions.get(projectId) === entry) fileRefreshRevisions.delete(projectId);
      }
    });
  }
  return refreshPromise;
}

function setupWindowActivityListeners() {
  if (windowActivityListenersBound) return;
  windowActivityListenersBound = true;
  if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
    try { windowBlurred = !document.hasFocus(); } catch (_) { windowBlurred = false; }
  }
  syncWindowActivityClasses();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      syncWindowActivityClasses();
      if (!isDocumentHidden()) flushDeferredHiddenRefresh();
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', () => {
      windowBlurred = true;
      syncWindowActivityClasses();
    });
    window.addEventListener('focus', () => {
      windowBlurred = false;
      syncWindowActivityClasses();
      if (!isDocumentHidden()) flushDeferredHiddenRefresh();
    });
  }
}

// A list owns its listener, observer and pending frame. Guard callbacks even
// after cancellation: the same DOM surface is reused across accounts.
function observeAssetWindow(list, scroller, paint, { synchronousScroll = false } = {}) {
  let frame = null;
  let disposed = false;
  let dirtyWhileHidden = false;
  const schedule = () => {
    if (disposed || frame !== null || owner.tab !== tabNavigationEpoch) return;
    if (isDocumentHidden()) {
      dirtyWhileHidden = true;
      return;
    }
    dirtyWhileHidden = false;
    if (!window.requestAnimationFrame) return paint();
    const epoch = tabNavigationEpoch;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      if (!disposed && epoch === tabNavigationEpoch && list.isConnected !== false) paint();
    });
  };
  const flushWhenVisible = () => {
    if (!dirtyWhileHidden || disposed || owner.tab !== tabNavigationEpoch) return;
    dirtyWhileHidden = false;
    schedule();
  };
  hiddenAssetWindowFlushers.add(flushWhenVisible);
  // Fixed-height Review, pending and nested lists must expose their new
  // range before scroll dispatch returns, even with a resize frame pending.
  const onScroll = synchronousScroll ? () => {
    if (!disposed && owner.tab === tabNavigationEpoch) paint();
  } : schedule;
  const observer = window.ResizeObserver && new window.ResizeObserver(schedule);
  const owner = {
    tab: tabNavigationEpoch,
    observer,
    dispose() {
      disposed = true;
      dirtyWhileHidden = false;
      hiddenAssetWindowFlushers.delete(flushWhenVisible);
      if (frame !== null) window.cancelAnimationFrame?.(frame);
      observer?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
    },
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  observer?.observe(scroller);
  return owner;
}

function indexWindowItems(virtual, items) {
  virtual.tab = tabNavigationEpoch;
  if (virtual.items === items) return;
  virtual.items = items;
  virtual.positions = new Map();
  items.forEach((item, index) => {
    const key = getRendererItemKey(item, index);
    virtual.positions.set(key, virtual.positions.has(key) ? null : index);
  });
}

function mountedIndices(list, virtual, start, end) {
  const indices = new Set();
  if (virtual.requestedIndex != null) indices.add(virtual.requestedIndex);
  for (let index = start; index < end; index++) indices.add(index);
  for (const row of list.children) {
    const index = virtual.positions.get(row.dataset.renderKey);
    if (index == null) continue;
    // A focused island still needs both tab neighbors, even after a large
    // wheel scroll. Native Tab/Shift+Tab then scrolls the next control into view.
    if (row.contains(document.activeElement)) {
      if (index > 0) indices.add(index - 1);
      indices.add(index);
      if (index + 1 < virtual.items.length) indices.add(index + 1);
      continue;
    }
    if (indices.has(index)) continue;
    if (row.dataset.renderKey === virtual.focusKey ||
        row.querySelector('.working-source-watch')?.open || row.querySelector('details[open]') ||
        (workingFileChoiceOwner?.choiceId && row.querySelector('.working-file-choice')?.dataset.choiceId === workingFileChoiceOwner.choiceId)) {
      indices.add(index);
    }
  }
  return [...indices].sort((a, b) => a - b);
}

function reconcileWindow(list, virtual, indices) {
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  reconcileKeyedList(list, indices.map(index => virtual.items[index]),
    (item, position, lookup) => virtual.build(item, indices[position], lookup),
    (item, position) => getRendererItemKey(item, indices[position]));
  Array.from(list.children).forEach((row, position) => {
    const index = indices[position];
    row.dataset.assetIndex = String(index);
    row.setAttribute('aria-posinset', String(index + 1));
    row.setAttribute('aria-setsize', String(virtual.items.length));
  });
  if (focused?.isConnected && document.activeElement !== focused && list.contains(focused)) {
    focused.focus?.({ preventScroll: true });
  }
}

function ensureVirtualAssetState(list, build) {
  let virtual = list.__assetReviewVirtualState;
  if (!virtual) {
    virtual = observeAssetWindow(list, list, () => paintAssetWindow(list, virtual), { synchronousScroll: true });
    list.__assetReviewVirtualState = virtual;
    list.classList.add('asset-virtual-list');
  }
  virtual.build = build;
  return virtual;
}

function renderVirtualAssetList(list, items, build) {
  if (!list) return;
  const virtual = ensureVirtualAssetState(list, build);
  indexWindowItems(virtual, items);
  const logicalHeight = `${items.length * ASSET_REVIEW_ROW_HEIGHT}px`;
  list.style.position = 'relative';
  list.style.height = logicalHeight;
  if (typeof list.style.setProperty === 'function') {
    list.style.setProperty('--asset-review-logical-height', logicalHeight);
  } else {
    list.style['--asset-review-logical-height'] = logicalHeight;
  }
  paintAssetWindow(list, virtual);
}

function getAssetReviewVirtualRange(list, itemCount) {
  if (itemCount === 0) return { start: 0, end: 0 };
  const scrollTop = Number.isFinite(list.scrollTop) ? Math.max(0, list.scrollTop) : 0;
  const viewportHeight = Number.isFinite(list.clientHeight) && list.clientHeight > 0
    ? list.clientHeight
    : ASSET_REVIEW_ROW_HEIGHT * 6;
  const firstVisible = Math.max(0, Math.floor(scrollTop / ASSET_REVIEW_ROW_HEIGHT) - ASSET_REVIEW_OVERSCAN);
  const requestedCount = Math.ceil(viewportHeight / ASSET_REVIEW_ROW_HEIGHT) + (ASSET_REVIEW_OVERSCAN * 2);
  const count = Math.min(ASSET_REVIEW_MOUNTED_ROW_LIMIT, Math.max(1, requestedCount));
  return {
    start: firstVisible,
    end: Math.min(itemCount, firstVisible + count),
  };
}

function paintAssetWindow(list, virtual) {
  const viewportHeight = Number.isFinite(list.clientHeight) && list.clientHeight > 0
    ? list.clientHeight
    : ASSET_REVIEW_ROW_HEIGHT * 6;
  const maxScrollTop = Math.max(0, (virtual.items.length * ASSET_REVIEW_ROW_HEIGHT) - viewportHeight);
  if (Number.isFinite(list.scrollTop) && list.scrollTop > maxScrollTop) list.scrollTop = maxScrollTop;
  const { start, end } = getAssetReviewVirtualRange(list, virtual.items.length);
  const indices = mountedIndices(list, virtual, start, end);
  reconcileWindow(list, virtual, indices);
  Array.from(list.children).forEach((row, position) => {
    row.style.position = 'absolute';
    row.style.top = `${indices[position] * ASSET_REVIEW_ROW_HEIGHT}px`;
    row.style.left = '0';
    row.style.right = '0';
    row.style.minHeight = `${ASSET_REVIEW_ROW_HEIGHT}px`;
    const selected = row.dataset.renderKey === state.assetReviewSelectedKey;
    row.setAttribute('aria-selected', String(selected));
    row.classList.toggle('is-selected', selected);
  });
}

// Working files share the page scroller. Keep their natural grid tracks:
// skipped tracks become margins, including the normal 8px inter-row gap.
// Measured heights include choices and nested lists, never the spacer margin.
const WORKING_TRACK_GAP = 8;
const WORKING_TRACK_ESTIMATE = 84;

function workingOffsets(virtual) {
  const offsets = [0];
  for (const key of virtual.keys) {
    offsets.push(offsets[offsets.length - 1] + (virtual.heights.get(key) || WORKING_TRACK_ESTIMATE));
  }
  return offsets;
}

function workingIndexAt(offsets, y) {
  let low = 0, high = offsets.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid + 1] <= y) low = mid + 1;
    else high = mid;
  }
  return low;
}

function paintWorkingWindow(list, virtual) {
  const { scroller, items, offsets } = virtual;
  const top = list.getBoundingClientRect && scroller.getBoundingClientRect
    ? scroller.getBoundingClientRect().top - list.getBoundingClientRect().top
    : scroller.scrollTop || 0;
  const viewport = scroller.clientHeight || WORKING_TRACK_ESTIMATE * 6;
  const full = items.length <= ASSET_WINDOW_THRESHOLD;
  const start = full ? 0 : Math.max(0, workingIndexAt(offsets, top) - ASSET_REVIEW_OVERSCAN);
  const end = full ? items.length : Math.min(items.length, workingIndexAt(offsets, top + viewport) + ASSET_REVIEW_OVERSCAN + 1);
  const indices = mountedIndices(list, virtual, start, end);
  // ResizeObserver reports the first measurement of each newly mounted row.
  // A measurement alone must not rebuild ambiguous rows and trigger another
  // observation indefinitely. Every data refresh invalidates this range.
  if (!virtual.indices || virtual.indices.length !== indices.length ||
      indices.some((value, position) => virtual.indices[position] !== value)) {
    const previous = virtual.observedRows;
    reconcileWindow(list, virtual, indices);
    for (const row of previous) {
      if (row.parentElement !== list) virtual.observer?.unobserve(row);
    }
    virtual.indices = indices;
    virtual.observedRows = new Set(list.children);
    for (const row of virtual.observedRows) {
      if (!previous.has(row)) virtual.observer?.observe(row);
    }
  }
  const rows = Array.from(list.children);
  let changed = false;
  rows.forEach((row, position) => {
    const index = indices[position];
    virtual.decorate(row, items[index]);
  });
  for (const row of rows) {
    const height = row.getBoundingClientRect?.().height;
    if (height && virtual.heights.get(row.dataset.renderKey) !== height + WORKING_TRACK_GAP) {
      virtual.heights.set(row.dataset.renderKey, height + WORKING_TRACK_GAP);
      changed = true;
    }
  }
  if (changed) virtual.offsets = workingOffsets(virtual);
  const next = virtual.offsets;
  rows.forEach((row, position) => {
    const index = indices[position];
    const from = position ? indices[position - 1] + 1 : 0;
    row.style.marginTop = `${next[index] - next[from]}px`;
    row.style.marginBottom = position === rows.length - 1 ? `${next[items.length] - next[index + 1]}px` : '';
  });
}

function renderWorkingWindow(list, items, build, decorate) {
  let virtual = list.__workingWindow;
  if (!virtual) {
    const scroller = $('.app-content') || list;
    virtual = observeAssetWindow(list, scroller, () => paintWorkingWindow(list, virtual));
    list.__workingWindow = virtual;
    virtual.scroller = scroller;
    virtual.heights = new Map();
    virtual.observedRows = new Set();
  }
  indexWindowItems(virtual, items);
  virtual.indices = null;
  virtual.keys = items.map(getRendererItemKey);
  for (const key of virtual.heights.keys()) {
    if (!virtual.positions.has(key)) virtual.heights.delete(key);
  }
  virtual.offsets = workingOffsets(virtual);
  virtual.build = build;
  virtual.decorate = decorate;
  paintWorkingWindow(list, virtual);
}

function resetWorkingWindow(list) {
  if (!list?.__workingWindow) return;
  list.__workingWindow.dispose();
  delete list.__workingWindow;
  for (const row of list.children) {
    row.style.marginTop = row.style.marginBottom = '';
    delete row.dataset.assetIndex;
    row.removeAttribute('aria-posinset');
    row.removeAttribute('aria-setsize');
  }
}

function resetVirtualAssetList(list) {
  if (!list) return;
  const virtual = list.__assetReviewVirtualState;
  virtual?.dispose();
  resetWorkingWindow(list);
  delete list.__workingBuild;
  delete list.__assetReviewVirtualState;
  list.__assetReviewAllItems = [];
  list.classList.remove('asset-virtual-list');
  list.style.height = '';
  list.style.position = '';
  if (typeof list.style.removeProperty === 'function') {
    list.style.removeProperty('--asset-review-logical-height');
  } else {
    delete list.style['--asset-review-logical-height'];
  }
  list.scrollTop = 0;
}

// The dashboard banner names files from the project it was rendered for.
function resetProjectReviewBanner() {
  const reviewEyebrow = $('#project-review-eyebrow');
  if (reviewEyebrow) reviewEyebrow.textContent = 'Project assets';
  const reviewAlert = $('#project-linking-alert');
  if (reviewAlert) reviewAlert.textContent = '';
  const reviewDetail = $('#project-review-detail');
  if (reviewDetail) reviewDetail.textContent = '';
}

function setAssetReviewProject(projectId) {
  if (state.assetReviewProjectId === projectId) return;
  const page = $('.app-content');
  if (state.assetReviewProjectId && page) page.scrollTop = 0;
  const choices = $('#working-file-choices');
  if (choices) {
    choices.replaceChildren();
    delete choices.dataset.choiceSignature;
    choices.classList.add('hidden');
  }
  state.assetReviewProjectId = projectId;
  assetWorkspaceRequestGeneration += 1;
  reconcileCurrentAssetReviewBatchControls();
  state.assetReviewSelectedKey = null;
  state.assetReviewLogicalItems = { working: [], existing: [], added: [], missing: [] };
  // Never show the previous project's save instruction or review banner
  // while the next loads.
  renderNeedsSaveAlert([]);
  resetProjectReviewBanner();
  for (const id of ['project-file-list', 'working-assets-list', 'existing-assets-list', 'added-assets-list', 'pending-file-list', 'recent-assets-list']) {
    const list = $(`#${id}`);
    if (!list) continue;
    resetVirtualAssetList(list);
    reconcileKeyedList(list, [], () => null);
  }
}

function focusSelectedProjectTarget(projectId) {
  const tabName = projectId ? 'current-project' : 'projects';
  const target = document.querySelector(`.app-tab[data-tab="${tabName}"]`);
  target?.focus?.({ preventScroll: true });
}

function setSelectedProject(projectId, { invalidate = false, restoreFocus = true } = {}) {
  const nextProjectId = typeof projectId === 'string' && projectId ? projectId : null;
  projectSelectionIntentEpoch += 1;
  if (state.selectedProjectId === nextProjectId && !invalidate) return false;

  if (activeAddFilesOperation && (invalidate || activeAddFilesOperation.projectId !== nextProjectId)) {
    const pending = activeAddFilesOperation;
    activeAddFilesOperation = null;
    try {
      window.crate?.cancelAddFiles?.(pending.projectId, pending.operationId)?.catch?.(() => {});
    } catch (_) {}
  }

  // The previous project's review is abandoned by this switch or reset.
  const abandonedReviewProjectId = packageReviewModalProjectId || state.selectedProjectId;
  const abandonedReviewToken = state.packageReviewToken;
  state.selectedProjectId = nextProjectId;
  projectSelectionEpoch += 1;
  fileRefreshRevisions.clear();
  if (typeof deferredHiddenRefresh !== 'undefined' && deferredHiddenRefresh) {
    deferredHiddenRefresh.pendingRevisions.clear();
  }
  assetReviewBatchProjection = null;
  reconcileCurrentAssetReviewBatchControls();
  workingSourceActions.clear();
  workingFileChoiceOwner = null;
  continuationChoiceOwner = null;
  continuationChoicePresentation = null;
  // A project switch invalidates every modal session.  The caller must not
  // allow an async callback from the previous project to reopen a modal.
  activeModalLease = null;
  modalLeaseSequence += 1;
  existingAssetsModalSessionId = null;
  packageReviewModalSessionId = null;
  packageReviewRequestId += 1;
  packageReviewConfirmationId += 1;
  packageReviewConfirmationInFlight = false;
  state.packageReviewToken = null;
  notifyPackageReviewClosed(abandonedReviewProjectId, abandonedReviewToken);
  packageReviewModalProjectId = null;
  packageReviewModalSelectionEpoch = null;
  packageReviewModalRequestId = null;
  hideExistingAssetsDecisionModal({ restoreFocus: false });
  hidePackageReviewDialog({ restoreFocus: false });
  hidePackageProgressModal();
  const successModal = $('#modal-success');
  if (successModal) {
    successModal.classList.add('hidden');
    successModal.removeEventListener('keydown', handlePackageSuccessKeydown);
  }
  for (const id of ['modal-upgrade', 'modal-delete-confirm', 'modal-edit-figma-link', 'modal-clear-all', 'modal-v2-results']) {
    $(`#${id}`)?.classList.add('hidden');
  }
  $('#modal-upgrade')?.removeEventListener('keydown', handlePackageLimitKeydown);
  state.pendingDeleteId = null;
  state.editFigmaProjectId = null;
  packageReviewOpener = null;
  setModalBackgroundState(false);
  setAssetReviewProject(nextProjectId);
  if (restoreFocus) focusSelectedProjectTarget(nextProjectId);
  return true;
}

function setVirtualAssetItems(list, items, build) {
  if (!list) return;
  if (list.__assetReviewVirtualState) {
    renderVirtualAssetList(list, items, build || list.__assetReviewVirtualState.build);
    return;
  }
  renderVirtualAssetList(list, items, build);
}

function setRendererActionBusy(element, busy, busyLabel, idleLabel = null) {
  if (!element) return;
  if (busy) {
    if (element.dataset) element.dataset.actionIdleLabel = idleLabel ?? element.textContent;
    element.setAttribute('aria-busy', 'true');
    element.classList.add('is-action-busy');
    if ('disabled' in element) element.disabled = true;
    if (busyLabel) element.textContent = busyLabel;
    return;
  }
  element.setAttribute('aria-busy', 'false');
  element.classList.remove('is-action-busy');
  if ('disabled' in element) element.disabled = false;
  const storedLabel = element.dataset?.actionIdleLabel;
  if (storedLabel !== undefined) element.textContent = storedLabel;
  if (element.dataset) delete element.dataset.actionIdleLabel;
}

async function runRendererAction(key, element, busyLabel, action, idleLabel = null, reconcileControls = null) {
  if (rendererActionsInFlight.has(key)) return undefined;
  rendererActionsInFlight.add(key);
  setRendererActionBusy(element, true, busyLabel, idleLabel);
  try {
    return await action();
  } finally {
    rendererActionsInFlight.delete(key);
    // Bulk controls are shared across project/account lifetimes. Their opt-in
    // cleanup projects current state after this reservation retires, rather
    // than restoring the captured element's old label and enabled state.
    if (reconcileControls) reconcileControls();
    else setRendererActionBusy(element, false, busyLabel, idleLabel);
  }
}

async function reconcileAddFilesRendererState(operation, selectionEpoch, selectionIntentEpoch) {
  const isCurrent = () => (
    activeAddFilesOperation === operation &&
    state.selectedProjectId === operation.projectId &&
    projectSelectionEpoch === selectionEpoch &&
    projectSelectionIntentEpoch === selectionIntentEpoch
  );
  const reconciliation = (async () => {
    const projects = await getAccountCurrentProjects();
    if (!isCurrent()) return false;
    state.projects = Array.isArray(projects) ? projects : [];
    if (!isCurrent()) return false;
    await renderFiles({ isCurrent });
    return isCurrent();
  })();
  let timeoutId = null;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => resolve(false), ADD_FILES_RENDER_RECONCILE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([reconciliation, timeout]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

// ===== Init =====
async function init() {
  try {
    if (typeof window.crate?.reportRendererInitEntered === 'function') {
      window.crate.reportRendererInitEntered();
    }
  } catch (_) {}
  setupEventListeners();

  if (!window.crate) {
    logRendererError('preload bridge unavailable during startup', 'window.crate missing');
    renderProjects();
    renderSettingsControls();
    renderFooter();
    return;
  }

  setupMainProcessListeners();
  await initializeAccountUI();
  const startupEpoch = accountWorkspaceEpoch;
  if (accountStatus.canUseWorkspace) await loadAccountWorkspace();
  else {
    try { window.crate.reportRendererStartupDataComplete?.(); } catch (_) {}
    reportVisibleRenderer();
  }
  accountStartupLoaded = true;
  if (accountStatus.canUseWorkspace && startupEpoch !== accountWorkspaceEpoch) await loadAccountWorkspace();
  renderAccount();
}

function readProjectSummaries() {
  return typeof window.crate.getProjectsSummary === 'function'
    ? window.crate.getProjectsSummary()
    : window.crate.getProjects();
}

async function getAccountCurrentProjects() {
  const epoch = accountWorkspaceEpoch;
  const projects = await readProjectSummaries();
  if (epoch !== accountWorkspaceEpoch) throw new Error('account_workspace_changed');
  return projects;
}

async function loadAccountWorkspace() {
  if (projectCreationPhase === 'reconciling') return requestProjectCreationRecovery();
  const epoch = accountWorkspaceEpoch;
  const readEpoch = projectListReadEpoch;

  try {
    const [projects, settings, usage] = await Promise.all([
      readProjectSummaries(),
      window.crate.getSettings(),
      window.crate.getUsage(),
    ]);
    if (epoch !== accountWorkspaceEpoch || readEpoch !== projectListReadEpoch || !accountStatus.canUseWorkspace) return;
    state.projects = Array.isArray(projects) ? projects : [];
    state.settings = settings && typeof settings === 'object' ? settings : {};
    state.usage = usage && typeof usage === 'object' ? usage : {};
    try {
      if (typeof window.crate.reportRendererStartupDataComplete === 'function') {
        window.crate.reportRendererStartupDataComplete();
      }
    } catch (_) {}
  } catch (e) {
    logRendererError('startup data load failed', e);
    try {
      if (typeof window.crate.reportRendererStartupDataFailed === 'function') {
        window.crate.reportRendererStartupDataFailed();
      }
    } catch (_) {}
  }

  if (epoch !== accountWorkspaceEpoch || !accountStatus.canUseWorkspace) return;
  renderProjects();
  renderSettingsControls();
  renderFooter();
  renderAccount();
  reportVisibleRenderer();
  renderFigmaSettings().catch((e) => logRendererError('Figma settings refresh failed', e));
}

function reportVisibleRenderer() {
  try {
    if (typeof window.crate.reportRendererFirstRenderComplete === 'function') {
      window.crate.reportRendererFirstRenderComplete();
    }
  } catch (_) {}
  try {
    const requestFrame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : window.requestAnimationFrame;
    if (typeof requestFrame === 'function') {
      requestFrame(() => {
        try {
          if (typeof window.crate?.reportRendererFirstFrame === 'function') {
            window.crate.reportRendererFirstFrame();
          }
        } catch (_) {}
      });
    }
  } catch (_) {}
}

// ===== Tab Switching =====
function switchTab(tabName, { isCurrent = () => true } = {}) {
  const navigationEpoch = ++tabNavigationEpoch;
  const normalizedTab = tabName === 'files' ? 'current-project' : tabName;

  $$('.app-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === normalizedTab));
  $$('.tab-content').forEach(tc => {
    tc.classList.toggle('active', tc.id === `tab-${normalizedTab}`);
  });

  if (normalizedTab === 'current-project') {
    return renderFiles({ isCurrent: () => navigationEpoch === tabNavigationEpoch && isCurrent() });
  } else if (normalizedTab === 'settings') {
    renderSettings();
  } else if (normalizedTab === 'projects') {
    renderProjects();
  }
}

// ===== Render Projects =====
function renderProjects() {
  const empty = $('#projects-empty');
  const list = $('#projects-list');
  const form = $('#new-project-form');

  if (isProjectCreationLocked()) {
    empty.classList.add('hidden');
    list.classList.add('hidden');
    form.classList.remove('hidden');
    updateAddProjectButton();
    return;
  }

  if (state.projects.length === 0) {
    empty.classList.remove('hidden');
    list.classList.add('hidden');
    form.classList.add('hidden');
  } else {
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    form.classList.add('hidden');
    renderProjectRows();
  }

  updateAddProjectButton();
}

function renderProjectRows() {
  const container = $('#project-rows');
  reconcileKeyedList(container, state.projects, project => {
    const row = document.createElement('div');
    row.className = `project-row ${project.status === 'watching' ? 'watching' : ''}`;
    row.dataset.id = project.id;

    const statusLabel = getStatusLabel(project);
    const pillText = project.status === 'watching' ? 'Watching'
      : project.status === 'paused' ? 'Start Watching'
      : 'Packaged \u2713';

    row.innerHTML = `
      <div class="project-dot ${project.status}"></div>
      <div class="project-info">
        <div class="project-name">${escapeHtml(project.name)}</div>
        <div class="project-status">${statusLabel}</div>
      </div>
      <span class="project-pill ${project.status}" data-id="${project.id}">${pillText}</span>
      <button class="project-delete" data-id="${project.id}" title="Remove project" aria-label="Remove project">&times;</button>
    `;

    // Click row -> go to Project Workspace
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('project-pill') || e.target.classList.contains('project-delete')) return;
      setSelectedProject(project.id);
      // Keep the selection assignment adjacent to navigation for the
      // source-bound keyboard-order contract; setSelectedProject performs
      // the session invalidation before this stable value is reaffirmed.
      state.selectedProjectId = project.id;
      switchTab('current-project');
    });

    // Click pill -> toggle watching
    const pill = row.querySelector('.project-pill');
    pill.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = project.status === 'watching' ? 'pauseProject' : 'startWatching';
      const busyLabel = project.status === 'watching' ? 'Pausing…' : 'Starting…';
      try {
        await runRendererAction(`watch:${project.id}`, pill, busyLabel, async () => {
          await window.crate[action](project.id);
          state.projects = await getAccountCurrentProjects();
          if (isTabActive('projects')) renderProjects();
          if (state.selectedProjectId === project.id && isTabActive('current-project')) await renderFiles();
        }, pillText);
      } catch (error) {
        logRendererError(`${action} failed`, error);
        showToast('Crate could not update watching. Try again.');
      }
    });

    // Click delete -> show confirmation
    const deleteBtn = row.querySelector('.project-delete');
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showDeleteConfirmation(project.id, project.name);
    });

    return row;
  }, project => `project:${project.id}`);
}

function getProjectIncludedFileCount(project) {
  const workspace = state.assetWorkspace;
  // Only the current backend projection knows selection and required-asset
  // overrides. Omit counts for other projects or while a refresh is pending;
  // project cards must not trigger their own per-project scans.
  if (!accountStatus.canUseWorkspace || state.selectedProjectId !== project.id ||
      workspace?.projectId !== project.id || assetWorkspaceLoadedRequestId !== assetWorkspaceRequestId ||
      assetWorkspaceProjectSnapshot !== project || state.projects.find(item => item.id === project.id) !== project ||
      !workspace.semanticCounts || !Array.isArray(workspace.files) ||
      !workspace.files.every(file => typeof file?.included === 'boolean')) return null;
  return workspace.files.filter(file => file.included).length;
}

function getStatusLabel(project) {
  const fileCount = getProjectIncludedFileCount(project);
  const filesText = fileCount === null ? '' : ` \u00B7 ${fileCount} included file${fileCount !== 1 ? 's' : ''}`;

  if (project.status === 'watching') {
    // v2.5.0: Remove mid-session file counter — only show count after packaging
    return `Watching`;
  } else if (project.status === 'paused') {
    return `Paused${filesText}`;
  } else {
    const date = project.packagedAt
      ? new Date(project.packagedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : '';
    return `Packaged${date ? ' \u00B7 ' + date : ''}${filesText}`;
  }
}

function updateAddProjectButton() {
  const startBtn = $('#btn-start-project');
  const addBtn = $('#btn-add-project');
  const atCap = state.projects.length >= MAX_PROJECTS;

  if (startBtn) {
    startBtn.disabled = atCap;
    if (atCap) {
      startBtn.setAttribute('data-tooltip', 'Maximum projects reached. Package or delete a project first.');
    } else {
      startBtn.removeAttribute('data-tooltip');
    }
  }

  if (addBtn) {
    addBtn.disabled = atCap;
    if (atCap) {
      addBtn.setAttribute('data-tooltip', 'Maximum projects reached. Package or delete a project first.');
    } else {
      addBtn.removeAttribute('data-tooltip');
    }
  }
}

// ===== New Project Form =====
let projectCreationPhase = 'idle';
let projectListReadEpoch = 0;
let projectCreationAttemptId = 0;
let projectCreationRecoveryRead = null;
let projectCreationFollowUpRead = null;
let projectCreationRecoveryRetry = null;
let projectCreationRecoveryFocusPending = false;
const PROJECT_RECOVERY_READ_TIMEOUT_MS = 10_000;

function projectListReadIsCurrent(epoch) {
  return epoch === projectListReadEpoch && projectCreationPhase === 'idle';
}

function isProjectCreationLocked() {
  return projectCreationPhase !== 'idle';
}

function getProjectCreationStatus() {
  let status = $('#project-creation-status');
  if (!status) {
    status = document.createElement('div');
    status.id = 'project-creation-status';
    status.className = 'form-subtitle';
    $('#new-project-form').appendChild(status);
  }
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  return status;
}

function setProjectCreationStatus(message) {
  const status = getProjectCreationStatus();
  status.textContent = message || '';
}

// True while the current create request includes a Figma link to check.
let projectCreationChecksFigmaLink = false;

function setProjectCreationPhase(phase) {
  projectCreationPhase = phase;
  const locked = isProjectCreationLocked();
  const busy = phase === 'creating' || (phase === 'reconciling' && !!projectCreationRecoveryRead);

  const createButton = $('#btn-create-project');
  if (createButton) {
    const atCap = state.projects.length >= MAX_PROJECTS;
    createButton.disabled = locked || atCap;
    // While recovery is checking saved projects, Start Watching stays disabled
    // under its own label; the recovery button carries the busy state.
    // While a create with a Figma link waits on the link check, the button
    // keeps its active look with a spinner (plan PR-5.4).
    const checkingFigmaLink = phase === 'creating' && projectCreationChecksFigmaLink;
    createButton.textContent = phase === 'creating'
      ? (checkingFigmaLink ? 'Checking Figma link\u2026' : 'Starting\u2026')
      : (phase === 'unresolved' ? 'Restart Crate to continue' : '\u25B6 Start Watching');
    createButton.setAttribute('aria-busy', phase === 'creating' ? 'true' : 'false');
    if (createButton.classList && typeof createButton.classList.toggle === 'function') {
      createButton.classList.toggle('is-figma-checking', checkingFigmaLink);
    }
  }
  if (phase === 'creating' || phase === 'unresolved') projectCreationRecoveryFocusPending = false;

  const cancelButton = $('#btn-cancel-project');
  if (cancelButton) cancelButton.disabled = locked;

  for (const selector of [
    '#input-project-name',
    '#input-figma-scope',
    '#input-figma-url',
    '#figma-section-toggle',
  ]) {
    const control = $(selector);
    if (control) control.disabled = locked;
  }

  const form = $('#new-project-form');
  if (form) form.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (projectCreationRecoveryRetry) {
    projectCreationRecoveryRetry.classList.toggle('hidden', phase !== 'reconciling');
    projectCreationRecoveryRetry.disabled = phase !== 'reconciling' || busy || !accountStatus.canUseWorkspace;
    projectCreationRecoveryRetry.textContent = busy && phase === 'reconciling' ? 'Checking…' : 'Check saved projects';
    projectCreationRecoveryRetry.setAttribute('aria-busy', busy && phase === 'reconciling' ? 'true' : 'false');
  }
  // Recovery spacing groups the status line with the recovery button only;
  // other project-creation messages keep the standard status spacing.
  $('#project-creation-status')?.classList.toggle('is-recovery-status', phase === 'reconciling');
  if (phase === 'creating') setProjectCreationStatus('Starting project. Please wait.');
}

// A user-activated recovery check returns focus once it settles, but only if
// focus was lost while the button was disabled or the form was hidden.
function isProjectCreationFocusLost() {
  const active = document.activeElement;
  return !active || active === document.body || active.disabled === true || !!active.closest?.('.hidden');
}

function settleProjectCreationRecoveryFocus() {
  if (!projectCreationRecoveryFocusPending) return;
  if (projectCreationPhase === 'reconciling') {
    const retry = projectCreationRecoveryRetry;
    if (!retry || projectCreationRecoveryRead || retry.disabled) return;
    projectCreationRecoveryFocusPending = false;
    if (isProjectCreationFocusLost()) retry.focus();
    return;
  }
  projectCreationRecoveryFocusPending = false;
  if (projectCreationPhase === 'idle' && isProjectCreationFocusLost()) $('.app-tab[data-tab="projects"]')?.focus();
}

function detachProjectCreationRecoveryRead() {
  const owner = projectCreationRecoveryRead;
  projectCreationRecoveryRead = null;
  if (owner) {
    clearTimeout(owner.timer);
    owner.detach();
  }
}

function finishProjectCreationAttempt() {
  detachProjectCreationRecoveryRead();
  projectListReadEpoch += 1;
  setProjectCreationPhase('idle');
}

function renderProjectCreationRecovery() {
  if (!projectCreationRecoveryRetry) {
    const button = document.createElement('button');
    button.id = 'btn-retry-project-recovery';
    button.type = 'button';
    button.className = 'app-btn';
    button.textContent = 'Check saved projects';
    button.style.marginTop = '8px';
    button.setAttribute('aria-describedby', 'project-creation-status');
    button.addEventListener('click', () => {
      if (button.disabled) return;
      // Reads saved projects only; the original create is never repeated.
      projectCreationRecoveryFocusPending = true;
      void requestProjectCreationRecovery();
    });
    getProjectCreationStatus();
    $('#new-project-form').appendChild(button);
    projectCreationRecoveryRetry = button;
  }
  setProjectCreationPhase('reconciling');
  setProjectCreationStatus(projectCreationRecoveryRead
    ? 'Checking your saved projects…'
    : accountStatus.canUseWorkspace
    ? 'Crate couldn’t confirm whether this project was saved. Crate will check your saved projects so you can see if it’s there.'
    : 'Sign in to check saved projects before starting another.');
}

function requestProjectCreationRecovery() {
  if (projectCreationPhase !== 'reconciling') return;
  if (!accountStatus.canUseWorkspace) {
    renderProjectCreationRecovery();
    return;
  }
  if (projectCreationRecoveryRead) {
    // A later authorization/retry trigger must survive a denied pending read.
    // One successful current read satisfies all demand; failures consume at
    // most one queued trigger, never generating their own automatic retries.
    projectCreationRecoveryRead.requestedAgain = true;
    return projectCreationRecoveryRead.promise;
  }
  const owner = {
    attempt: projectCreationAttemptId,
    accountEpoch: accountWorkspaceEpoch,
    readEpoch: projectListReadEpoch,
    requestedAgain: false,
    timer: null,
    detach: null,
    promise: null,
  };
  projectCreationRecoveryRead = owner;
  const isCurrent = () => projectCreationRecoveryRead === owner &&
    owner.attempt === projectCreationAttemptId && owner.accountEpoch === accountWorkspaceEpoch &&
    owner.readEpoch === projectListReadEpoch && projectCreationPhase === 'reconciling';
  const stopped = new Promise(resolve => {
    owner.detach = () => resolve({ stopped: true });
    owner.timer = setTimeout(owner.detach, PROJECT_RECOVERY_READ_TIMEOUT_MS);
  });
  let read;
  try { read = readProjectSummaries(); }
  catch (error) { read = Promise.reject(error); }
  owner.promise = (async () => {
    try {
      const result = await Promise.race([
        Promise.resolve(read).then(projects => ({ projects }), error => ({ error })),
        stopped,
      ]);
      if (!isCurrent()) return;
      if (accountStatus.canUseWorkspace && Array.isArray(result.projects)) {
        state.projects = result.projects;
        finishProjectCreationAttempt();
        setProjectCreationStatus('Review your saved projects before starting another.');
        renderProjects();
        settleProjectCreationRecoveryFocus();
      }
    } finally {
      clearTimeout(owner.timer);
      // A retired read, including its rejection/finally, cannot release the
      // current generation's owner or an entirely new creation attempt.
      if (isCurrent()) {
        projectCreationRecoveryRead = null;
        const retry = owner.requestedAgain && accountStatus.canUseWorkspace;
        renderProjectCreationRecovery();
        if (retry) await requestProjectCreationRecovery();
        else settleProjectCreationRecoveryFocus();
      }
    }
  })();
  renderProjectCreationRecovery();
  return owner.promise;
}

async function reconcileRetiredProjectCreation() {
  // Only known settled results reach this path. Main can reject after saving,
  // so recovery reads saved projects and never repeats the original creation.
  // Unknown transport outcomes and create deadlines stay unresolved.
  detachProjectCreationRecoveryRead();
  projectListReadEpoch += 1;
  setProjectCreationPhase('reconciling');
  await requestProjectCreationRecovery();
}

function enterProjectCreationUnresolved(message) {
  detachProjectCreationRecoveryRead();
  projectListReadEpoch += 1;
  setProjectCreationPhase('unresolved');
  setProjectCreationStatus(message);
  showToast(message);
}

function mergeCreatedProjectIntoState(project) {
  if (!project || !project.id || state.projects.some(item => item.id === project.id)) return;
  state.projects = [
    ...state.projects.map(item => item.status === 'watching' ? { ...item, status: 'paused' } : item),
    project,
  ];
}

function completeProjectCreation(project) {
  finishProjectCreationAttempt();
  mergeCreatedProjectIntoState(project);
  setSelectedProject(project.id);
  setProjectCreationStatus('Project started.');
  showToast('Project started.');
  hideNewProjectForm();
  renderProjects();
  switchTab('current-project');
  return true;
}

function showNewProjectForm() {
  if (isProjectCreationLocked()) {
    showToast('Restart Crate before starting another project.');
    return;
  }
  if (state.projects.length >= MAX_PROJECTS) return;

  $('#projects-empty').classList.add('hidden');
  $('#projects-list').classList.add('hidden');
  $('#new-project-form').classList.remove('hidden');
  const input = $('#input-project-name');
  input.value = '';
  input.focus();

  state.figmaScopeMode = 'current-page';
  const figmaScopeInput = $('#input-figma-scope');
  if (figmaScopeInput) {
    figmaScopeInput.value = 'current-page';
  }
  const figmaUrlInput = $('#input-figma-url');
  if (figmaUrlInput) figmaUrlInput.value = '';
  const figmaError = $('#figma-section-error');
  if (figmaError) {
    figmaError.classList.add('hidden');
    figmaError.textContent = '';
  }
  state.figmaSectionExpanded = false;
  setFigmaSectionExpanded(false);
  setProjectCreationStatus('');

  // Update template display from current settings
  const templateDisplay = $('#naming-template-display');
  if (templateDisplay) {
    templateDisplay.textContent = state.settings.namingTemplate || DEFAULT_NAMING_TEMPLATE;
  }

  updateNamingPreview();
}

function hideNewProjectForm() {
  if (isProjectCreationLocked()) return;
  $('#new-project-form').classList.add('hidden');
  renderProjects();
}

async function createProject() {
  if (isProjectCreationLocked()) return;

  const name = $('#input-project-name').value.trim();
  if (!name) {
    showToast('Enter a project name to continue.');
    $('#input-project-name').focus();
    return;
  }

  if (state.projects.length >= MAX_PROJECTS) {
    showToast('Maximum projects reached. Package or delete a project first.');
    return;
  }

  const figmaScopeInput = $('#input-figma-scope');
  state.figmaScopeMode = figmaScopeInput ? figmaScopeInput.value : 'current-page';

  const figmaUrlInput = $('#input-figma-url');
  const figmaError = $('#figma-section-error');
  let figmaUrl = null;
  if (state.figmaSectionExpanded && figmaUrlInput) {
    const candidate = figmaUrlInput.value.trim();
    if (candidate) {
      if (!isValidFigmaUrl(candidate)) {
        if (figmaError) {
          figmaError.textContent = "That doesn't look like a Figma file URL. Try a URL like https://www.figma.com/file/ABC123/My-File.";
          figmaError.classList.remove('hidden');
        }
        return;
      }
      figmaUrl = candidate;
    }
  }

  if (figmaError) {
    figmaError.classList.add('hidden');
    figmaError.textContent = '';
  }

  const creationAttempt = ++projectCreationAttemptId;
  const creationAccountEpoch = accountWorkspaceEpoch;
  projectListReadEpoch += 1;
  projectCreationChecksFigmaLink = !!figmaUrl;
  setProjectCreationPhase('creating');
  let createRequestTimer = null;

  try {
    let result = null;
    let createError = null;
    const timeoutResult = {};
    let createRequestResult;
    try {
      createRequestResult = window.crate.createProject(name, 'automatic', state.figmaScopeMode, figmaUrl);
    } catch (error) {
      createRequestResult = Promise.reject(error);
    }
    const createRequest = Promise.resolve(createRequestResult).then(
      requestResult => ({ result: requestResult, error: null }),
      error => ({ result: null, error })
    );
    const createOutcome = await Promise.race([
      createRequest,
      new Promise(resolve => {
        createRequestTimer = setTimeout(
          () => resolve(timeoutResult),
          figmaUrl ? PROJECT_CREATION_FIGMA_REQUEST_TIMEOUT_MS : PROJECT_CREATION_REQUEST_TIMEOUT_MS
        );
      }),
    ]);
    if (createOutcome === timeoutResult) {
      const message = 'Crate could not confirm whether the project started. Restart Crate before trying again.';
      enterProjectCreationUnresolved(message);
      return;
    }
    result = createOutcome.result;
    createError = createOutcome.error;
    clearTimeout(createRequestTimer);
    createRequestTimer = null;

    const hasTypedError = !!result && typeof result.error === 'string';
    const typedError = hasTypedError ? result.error : null;
    const figmaLinkErrorMessage = getFigmaLinkErrorMessage(typedError);
    const knownNonPersistingError = typedError === 'max_projects_reached' || !!figmaLinkErrorMessage;
    const accountRejected = typeof createError?.message === 'string' &&
      createError.message.endsWith('Sign in to Crate to use your workspace.');
    // Main checks token expiry before the account-change notification reaches
    // this renderer. Its settled rejection must reconcile even at the old epoch.
    if (accountRejected || (creationAccountEpoch !== accountWorkspaceEpoch &&
        ((!hasTypedError && result?.id) || knownNonPersistingError))) {
      await reconcileRetiredProjectCreation();
      return;
    }
    if (!hasTypedError && result && result.id) {
      try {
        // Creation has settled successfully. An account transition must be
        // able to retire this follow-up even if the IPC read never settles.
        const owner = {};
        const retired = new Promise(resolve => { owner.detach = () => resolve(null); });
        projectCreationFollowUpRead = owner;
        try {
          const projects = await Promise.race([getAccountCurrentProjects(), retired]);
          if (creationAccountEpoch === accountWorkspaceEpoch && Array.isArray(projects)) state.projects = projects;
        } finally {
          if (projectCreationFollowUpRead === owner) projectCreationFollowUpRead = null;
        }
      } catch (refreshError) {
        logRendererError('Project creation state could not refresh', refreshError);
      }
      if (creationAccountEpoch !== accountWorkspaceEpoch) {
        await reconcileRetiredProjectCreation();
        return;
      }
      completeProjectCreation(state.projects.find(project => project.id === result.id) || result);
      return;
    }

    if (figmaLinkErrorMessage && figmaError) {
      figmaError.textContent = figmaLinkErrorMessage;
      figmaError.classList.remove('hidden');
      setProjectCreationStatus('');
    } else if (typedError === 'max_projects_reached') {
      setProjectCreationStatus('Maximum projects reached. Package or delete a project first.');
      showToast('Maximum projects reached. Package or delete a project first.');
    } else if (hasTypedError && !knownNonPersistingError) {
      const message = 'Crate could not verify which project started. Restart Crate before trying again.';
      enterProjectCreationUnresolved(message);
      return;
    } else {
      if (createError) logRendererError('Project creation failed', createError);
      const message = 'Crate could not confirm whether the project started. Restart Crate before trying again.';
      enterProjectCreationUnresolved(message);
      return;
    }
  } finally {
    if (createRequestTimer) clearTimeout(createRequestTimer);
    if (creationAttempt === projectCreationAttemptId && projectCreationPhase === 'creating') finishProjectCreationAttempt();
  }
}

function setFigmaSectionExpanded(expanded) {
  state.figmaSectionExpanded = !!expanded;
  const body = $('#figma-section-body');
  const toggle = $('#figma-section-toggle');
  const icon = toggle ? toggle.querySelector('.figma-section-icon') : null;
  if (body) body.classList.toggle('hidden', !expanded);
  if (toggle) toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (icon) icon.innerHTML = expanded ? '&#x25BC;' : '&#x25B6;';
}

// ===== Naming Preview =====
function cleanName(s) {
  const cleaned = `${s || ''}`.replace(/[^a-zA-Z0-9 ._\-()]/g, '').replace(/\s+/g, ' ').trim();
  if (cleaned === '.' || cleaned === '..') return DEFAULT_PACKAGE_FOLDER_NAME;
  return cleaned || DEFAULT_PACKAGE_FOLDER_NAME;
}

function resolveNamingTemplate(template, name) {
  const dateStr = new Date().toISOString().split('T')[0];
  // Use the full project name — no client/project splitting.
  const folderName = sanitizeNamingTemplate(template)
    .replace('{Project}', cleanName(name || 'Project'))
    .replace('{Date}', dateStr);
  return sanitizePackageFolderName(folderName);
}

function getProjectFigmaScopeMode(project) {
  const projectMode = project && project.figmaScopeMode;
  if (projectMode === 'current-page' || projectMode === 'entire-file') return projectMode;

  return 'current-page';
}

function isFigmaFile(file) {
  if (!file || typeof file !== 'object') return false;
  if (file.source === 'figma-auto' || file.source === 'fig-scan') return true;
  return Boolean(file.figmaFileKey || file.figmaAssetKey || file.figmaPageId || file.figmaPageName);
}

function projectHasFigmaContext(project) {
  if (!project || typeof project !== 'object') return false;
  const trackedFiles = Array.isArray(project.figmaTrackedFiles) ? project.figmaTrackedFiles : [];
  const sessionTrackedFiles = project.figmaSession && Array.isArray(project.figmaSession.trackedFiles)
    ? project.figmaSession.trackedFiles
    : [];
  if (trackedFiles.length > 0) return true;
  if (sessionTrackedFiles.length > 0) return true;
  const files = Array.isArray(project.files) ? project.files : [];
  const pendingFiles = Array.isArray(project.pendingFiles) ? project.pendingFiles : [];
  return [
    ...files,
    ...pendingFiles
  ].some(isFigmaFile);
}

function getProjectFigmaScopeLabel(project) {
  const scopeMode = getProjectFigmaScopeMode(project);
  if (scopeMode === 'entire-file') return 'Entire File';

  const trackedFiles = (project && project.figmaSession && project.figmaSession.trackedFiles) || [];
  const lockedPageNames = Array.from(new Set(
    trackedFiles
      .map(file => file && file.lockedPageName)
      .filter(Boolean)
  ));

  if (lockedPageNames.length === 1) {
    return `Current Page Only - ${lockedPageNames[0]}`;
  }
  if (lockedPageNames.length > 1) {
    return `Current Page Only - ${lockedPageNames.length} locked pages`;
  }

  const lockStatuses = new Set(
    trackedFiles
      .map(file => file && file.lockStatus)
      .filter(Boolean)
  );
  if (lockStatuses.has('unresolved')) {
    return 'Current Page Only (page lock unresolved)';
  }
  if (lockStatuses.has('pending')) {
    return 'Current Page Only (resolving page lock)';
  }
  return 'Current Page Only (locked at session start)';
}

function getProjectFigmaWarning(project) {
  const warnings = (project && project.figmaSession && project.figmaSession.warnings) || [];
  return warnings[0] || '';
}

function normalizeFigmaFailureCategory(value) {
  return FIGMA_FAILURE_CATEGORIES.has(value) ? value : null;
}

function getFigmaFailureCategoryFromScope(scope = {}) {
  if (!scope || typeof scope !== 'object') return null;
  const statusReason = typeof scope.statusReason === 'string' ? scope.statusReason : '';
  if (statusReason === 'figma-connection-invalid') return 'connection';
  if (statusReason === 'figma-current-page-rate-limited') return 'rate-limited';
  if (statusReason === 'figma-current-page-zero-image-refs') return 'informational';
  if (FIGMA_SCOPE_FAILURE_STATUS_REASONS.has(statusReason)) return 'scope';
  if (statusReason === 'figma-current-page-file-fetch-failed') return 'unknown';
  return null;
}

function getFigmaFailureCategoryFromWarning(warning) {
  const lowerWarning = typeof warning === 'string' ? warning.toLowerCase() : '';
  if (!lowerWarning) return null;
  // "Crate" contains "rate", so match the word, not the substring.
  if (/\brate\b|\brate[- ]limit/.test(lowerWarning) || lowerWarning.includes('429') || lowerWarning.includes('cooldown')) {
    return 'rate-limited';
  }
  if (lowerWarning.includes('not connected') || lowerWarning.includes('reconnect in settings')) {
    return 'connection';
  }
  if (
    lowerWarning.includes('could not find the requested page') ||
    lowerWarning.includes('could not find the requested node') ||
    lowerWarning.includes('could not find a page or node') ||
    lowerWarning.includes('prototype link')
  ) return 'scope';
  if (lowerWarning.includes('no exportable image assets')) return 'informational';
  if (lowerWarning.includes('too large for crate to read')) return 'too-large';
  if (lowerWarning.includes('did not finish sending this file in time')) return 'figma-busy';
  return null;
}

function getProjectFigmaFailureCategory(project) {
  const trackedFiles = (project && project.figmaSession && project.figmaSession.trackedFiles) || [];
  const categories = trackedFiles
    .map(file => normalizeFigmaFailureCategory(file && file.failureCategory) || getFigmaFailureCategoryFromScope(file))
    .filter(Boolean);
  for (const category of ['connection', 'rate-limited', 'file-access', 'too-large', 'figma-busy', 'scope', 'unknown', 'figma-changed', 'informational']) {
    if (categories.includes(category)) return category;
  }
  return getFigmaFailureCategoryFromWarning(getProjectFigmaWarning(project));
}

function getProjectFigmaRateLimitRetryAt(project) {
  const retryAt = project && project.figmaSession && project.figmaSession.rateLimitRetryAt;
  return Number.isSafeInteger(retryAt) && retryAt > Date.now() && retryAt <= Date.now() + (31 * 24 * 60 * 60 * 1000)
    ? retryAt
    : null;
}

// #384 fix c1 (FU-1): `now` is the caller's clock, so one message decides
// every branch with one reading of it.
function formatFigmaRetryTime(retryAt, now = Date.now()) {
  if (
    !Number.isSafeInteger(retryAt) ||
    retryAt <= now ||
    retryAt > now + (31 * 24 * 60 * 60 * 1000)
  ) return '';
  const retryDate = new Date(retryAt);
  if (!Number.isFinite(retryDate.getTime())) return '';
  const today = new Date(now);
  const sameDay = retryDate.getFullYear() === today.getFullYear() &&
    retryDate.getMonth() === today.getMonth() &&
    retryDate.getDate() === today.getDate();
  const formatted = retryDate.toLocaleString([], sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `Try again after ${formatted}.`;
}

// Route B r2 (D, approved by Bryant): Connect refused because Figma asked
// Crate to wait.  `retryAt` is the wait's end when Crate knows it.
function getFigmaConnectWaitMessage(retryAt, now = Date.now()) {
  const retryText = formatFigmaRetryTime(retryAt, now);
  if (retryText) return `Figma is temporarily limiting connection checks. ${retryText}`;
  if (Number.isSafeInteger(retryAt) && retryAt > 0 && retryAt <= now) {
    return 'Figma was limiting connection checks. Try connecting again now.';
  }
  return 'Figma is temporarily limiting connection checks. Wait for the cooldown, then try again.';
}

function getFigmaWarningDisplayText(warning, retryAt = null, failureCategory = null) {
  const message = typeof warning === 'string' ? warning.trim() : '';
  if (!message) return '';
  const lowerMessage = message.toLowerCase();
  const category = normalizeFigmaFailureCategory(failureCategory) || getFigmaFailureCategoryFromWarning(message);
  const isRateLimited = category === 'rate-limited' || (!category && (/\brate\b|\brate[- ]limit/.test(lowerMessage) || lowerMessage.includes('429') || lowerMessage.includes('cooldown')));
  const retryText = isRateLimited ? formatFigmaRetryTime(retryAt) : '';
  return retryText ? `${message} ${retryText}` : message;
}

function getFigmaFailureAction(category, retryAt = null, project = null) {
  switch (category) {
    case 'connection':
      return 'Reconnect Figma in Settings.';
    case 'rate-limited':
      return formatFigmaRetryTime(retryAt) || 'Wait for the Figma cooldown, then try again.';
    case 'file-access':
      return 'Check access or replace the Figma link, then try again.';
    case 'scope':
      return 'Use the exact Figma page or layer link, or replace the Figma link, then try again.';
    case 'too-large':
      return 'Crate cannot read Figma files this large yet. Remove this Figma link before packaging, or use a smaller file.';
    case 'figma-busy':
      // Route B r2 (C, approved): Crate does not try again by itself.
      return `${isFigmaProjectNotWatching(project) ? FIGMA_RETRY_PAUSED_SENTENCE : FIGMA_RETRY_WATCHING_SENTENCE} ${FIGMA_RETRY_CARD_LINE}`;
    case 'figma-changed':
      return 'Use Scan Now in Settings to read the latest version now.';
    case 'informational':
      return 'This page has no exportable image assets.';
    case 'unknown':
    default:
      return 'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.';
  }
}

function getFigmaFailureTitle(category) {
  switch (category) {
    case 'connection': return 'Figma connection required';
    case 'rate-limited': return 'Figma rate limiting';
    case 'file-access': return 'Figma file access required';
    case 'scope': return 'Figma page or layer link required';
    case 'too-large': return 'Figma file too large to read';
    case 'figma-busy': return 'Figma did not respond in time';
    case 'figma-changed': return 'Figma file changed';
    case 'informational': return 'No exportable Figma assets';
    case 'unknown':
    default: return 'Figma scan needs attention';
  }
}

function renderFigmaWarningCard(container, warning, retryAt = null, failureCategory = null, project = null) {
  if (!container) return;
  // The card sits on the Current Project view, beside the file's label.
  const message = getFigmaProjectWarningText(warning, project, { changedLabelInView: true });
  container.innerHTML = '';
  container.className = 'figma-warning-card hidden';

  if (!message) return;

  const safeMessage = sanitizeRendererLogText(message);
  const category = normalizeFigmaFailureCategory(failureCategory)
    || getFigmaFailureCategoryFromWarning(message)
    || 'unknown';
  const isInformational = category === 'informational' || category === 'figma-changed';
  // Round 5c: a refused version check has its own heading; the note already
  // says to use Scan Now, so no second Scan Now line.
  const versionNotChecked = category === 'figma-changed' && isFigmaVersionNotCheckedNote(message);
  // Route B r2 (C4, approved): a file Crate has never read has its own
  // heading; the row text is the body and there is no action line.
  const neverRead = category === 'figma-changed' && !versionNotChecked && isFigmaNeverReadNote(message);
  const title = versionNotChecked
    ? 'Figma version not checked'
    : (neverRead ? 'Figma file not scanned' : getFigmaFailureTitle(category));
  const action = versionNotChecked || neverRead ? '' : getFigmaFailureAction(category, retryAt, project);

  container.classList.remove('hidden');

  const titleEl = document.createElement('div');
  titleEl.className = 'figma-warning-title';
  titleEl.textContent = title;

  const actionEl = document.createElement('div');
  actionEl.className = 'figma-warning-copy';
  actionEl.textContent = action;

  const statusEl = document.createElement('div');
  statusEl.className = 'figma-warning-status';
  statusEl.textContent = isInformational ? 'Info' : 'Blocked';

  const noteTitle = document.createElement('div');
  noteTitle.className = 'figma-warning-title';
  noteTitle.textContent = isInformational ? 'Figma scan note' : 'Do not package yet';

  const noteCopy = document.createElement('div');
  noteCopy.className = 'figma-warning-copy';
  noteCopy.textContent = safeMessage;

  container.append(...(action ? [titleEl, actionEl] : [titleEl]), statusEl, noteTitle, noteCopy);
}

function updateNamingPreview() {
  const template = state.settings.namingTemplate || DEFAULT_NAMING_TEMPLATE;
  const input = $('#input-project-name');
  const name = input ? input.value.trim() : '';
  const preview = resolveNamingTemplate(template, name);
  const previewEl = $('#naming-preview-text');
  if (previewEl) previewEl.textContent = preview;
  return preview;
}

// ===== Render Files =====
async function renderFiles(renderOptions = {}) {
  const renderRequestId = ++fileWorkspaceRenderRequestId;
  const workspaceRequestId = ++assetWorkspaceRequestId;
  assetReviewBatchProjection = null;
  reconcileCurrentAssetReviewBatchControls();
  const isRenderCurrent = typeof renderOptions.isCurrent === 'function'
    ? renderOptions.isCurrent
    : () => true;
  if (!isRenderCurrent()) return;
  const viewState = getRendererViewState();
  const noProject = $('#files-no-project');
  const filesView = $('#files-view');

  // If no project is selected, try to auto-select an active one
  if (!state.selectedProjectId) {
    const watching = state.projects.find(p => p.status === 'watching');
    if (watching) {
      setSelectedProject(watching.id);
    }
  }

  if (!state.selectedProjectId) {
    setActiveFileVisualProject(null);
    setAssetReviewProject(null);
    noProject.innerHTML = '<div class="app-empty-icon">&#x1F4C2;</div><div class="app-empty-title">No project selected</div>';
    noProject.classList.remove('hidden');
    filesView.classList.add('hidden');
    restoreRendererViewState(viewState);
    return;
  }

  const project = state.projects.find(p => p.id === state.selectedProjectId);
  if (!project) {
    setActiveFileVisualProject(null);
    setAssetReviewProject(null);
    noProject.innerHTML = '<div class="app-empty-icon">&#x1F4C2;</div><div class="app-empty-title">No project selected</div>';
    noProject.classList.remove('hidden');
    filesView.classList.add('hidden');
    restoreRendererViewState(viewState);
    return;
  }

  setActiveFileVisualProject(project.id);
  setAssetReviewProject(project.id);

  // Show empty state when project is packaged or not actively watching
  if (project.status === 'packaged') {
    noProject.innerHTML = '<p style="color:#9ca3af;font-size:13px;text-align:center;padding:32px 16px;">Project packaged</p>';
    noProject.classList.remove('hidden');
    filesView.classList.add('hidden');
    restoreRendererViewState(viewState);
    return;
  }

  noProject.classList.add('hidden');
  filesView.classList.remove('hidden');

  // Project name
  $('#files-project-name').textContent = project.name;

  // Status bar
  const statusBar = $('#files-status-bar');
  const statusDot = $('#files-status-dot');
  const statusText = $('#files-status-text');
  const figmaScopeText = $('#files-figma-scope');
  const figmaWarningText = $('#files-figma-warning');

  statusBar.className = `app-status ${project.status !== 'watching' ? project.status : ''}`;
  statusDot.className = `app-dot ${project.status !== 'watching' ? project.status : ''}`;

  statusText.textContent = getStatusLabel(project);

  if (figmaScopeText) {
    const trackedFiles = (project.figmaTrackedFiles || []);
    const hasLink = trackedFiles.length > 0;
    figmaScopeText.innerHTML = '';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'figma-link-label';
    if (hasLink) {
      labelSpan.textContent = `Figma scope: ${getProjectFigmaScopeLabel(project)}`;
    } else {
      labelSpan.textContent = '+ Link a Figma file (optional)';
    }
    figmaScopeText.appendChild(labelSpan);
    figmaScopeText.classList.toggle('linked', hasLink);
    figmaScopeText.classList.toggle('unlinked', !hasLink);
    figmaScopeText.onclick = () => openEditFigmaLinkModal(project.id);
  }
  if (figmaWarningText) {
    const warning = getProjectFigmaWarning(project);
    renderFigmaWarningCard(
      figmaWarningText,
      warning,
      getProjectFigmaRateLimitRetryAt(project),
      getProjectFigmaFailureCategory(project),
      project
    );
  }

  const excludedAssetKeys = new Set(project.excludedAssetKeys || []);
  const visiblePendingFiles = (project.pendingFiles || []).filter(file => !excludedAssetKeys.has(getAssetReviewExclusionKey(file)));
  const workspaceAccount = accountWorkspaceEpoch, workspaceSelection = projectSelectionEpoch;
  const workspaceGeneration = assetWorkspaceRequestGeneration;
  const workspaceStatus = project.status;
  let assetWorkspace = null;
  if (typeof window.crate?.getAssetWorkspace === 'function') {
    try {
      assetWorkspace = await window.crate.getAssetWorkspace(project.id);
    } catch (error) {
      logRendererError('asset workspace unavailable', error);
    }
  }
  if (
    renderRequestId !== fileWorkspaceRenderRequestId ||
    workspaceAccount !== accountWorkspaceEpoch || workspaceSelection !== projectSelectionEpoch ||
    workspaceGeneration !== assetWorkspaceRequestGeneration || project.status !== workspaceStatus ||
    state.projects.find(item => item.id === project.id) !== project ||
    workspaceRequestId !== assetWorkspaceRequestId ||
    state.selectedProjectId !== project.id ||
    !isRenderCurrent()
  ) return;
  const authoritative = !!assetWorkspace && assetWorkspace.projectId === project.id && Array.isArray(assetWorkspace.files);
  if (!authoritative) {
    if (workspaceGeneration !== assetWorkspaceRequestGeneration ||
        state.projects.find(item => item.id === project.id) !== project) return;
    assetWorkspace = {
      projectId: project.id,
      files: (project.files || []).map(file => ({
        name: file.name,
        ext: getFileExtension(file),
        appFamily: file.captureEvidence?.appFamily || getAppFamilyFromExtension(file),
        sourceName: sanitizeRendererSourceName(file.captureEvidence?.sourceName),
        assetOrigin: file.assetOrigin,
        projectRole: file.projectRole,
        protectedSource: true,
        excluded: excludedAssetKeys.has(getAssetReviewExclusionKey(file)),
        visualIdentity: null,
        visualRevision: null,
        selectionUnavailable: true,
      })),
      pendingFiles: (project.pendingFiles || []).map(file => ({
        name: file.name,
        projectRole: file.projectRole,
        ext: getFileExtension(file),
        appFamily: file.captureEvidence?.appFamily || getAppFamilyFromExtension(file),
        sourceName: sanitizeRendererSourceName(file.captureEvidence?.sourceName),
        protectedSource: true,
        excluded: excludedAssetKeys.has(getAssetReviewExclusionKey(file)),
        visualIdentity: null,
        visualRevision: null,
        selectionUnavailable: true,
      })),
    };
    displayOnlyAssetWorkspaces.add(assetWorkspace);
  }
  state.assetWorkspace = assetWorkspace;
  const latest = getRendererViewState();
  if (viewState.watchFocus || latest.watchFocus || viewState.workingChoiceFocus || latest.workingChoiceFocus || latest.activeElement !== viewState.activeElement) {
    // Read the latest intent before reconciliation can detach its node and
    // leave body focused. Keep the original request/context fence: recapturing
    // focus must not revive a refresh retired by navigation or a modal change.
    viewState.activeElement = latest.activeElement;
    viewState.activeId = null;
    viewState.activeRenderKey = null;
    viewState.activeClassName = null;
    viewState.workingChoiceFocus = latest.workingChoiceFocus
      ? { ...latest.workingChoiceFocus, context: viewState.focusContext }
      : null;
    viewState.watchFocus = latest.watchFocus
      ? { ...latest.watchFocus, context: viewState.focusContext }
      : null;
    // A newer external control may stay connected. For any other target,
    // retire the old intent instead of guessing a replacement control.
  }

  // Replacing a busy card can blur it before hierarchy reconciliation.
  const focusedWindow = viewState.workingChoiceFocus?.surface?.__workingWindow;
  if (focusedWindow) focusedWindow.focusKey = `visual:${viewState.workingChoiceFocus.source}`;
  renderWorkingFileChoices(project, authoritative ? assetWorkspace : null, { restoreFocus: false });
  assetWorkspaceLoadedRequestId = authoritative ? workspaceRequestId : 0;
  assetWorkspaceProjectSnapshot = project;
  assetReviewBatchProjection = authoritative
    ? captureAssetReviewBatchProjection(project, assetWorkspace, workspaceRequestId) : null;
  watchCoveragePresentation = authoritative ? captureWatchCoveragePresentation(project, assetWorkspace) : null;
  // Display reuse never supplies the authoritative refresh receipt or mutation authority.
  displayOnlyAssetWorkspaceProvenance = authoritative ? null : {
    workspace: assetWorkspace, requestId: workspaceRequestId, project,
    account: workspaceAccount, selection: workspaceSelection, generation: workspaceGeneration,
  };
  statusText.textContent = getStatusLabel(project);
  if (isTabActive('projects')) renderProjectRows();

  // Pending files (Tier 2)
  renderPendingFiles(project, assetWorkspace.pendingFiles);

  // Persistent project asset workspace
  renderAssetWorkspace(project, {
    hasActiveCandidates: visiblePendingFiles.length > 0,
    trackedFigmaFiles: Array.isArray(assetWorkspace.trackedFigmaFiles)
      ? assetWorkspace.trackedFigmaFiles
      : null,
  }, assetWorkspace.files);
  if (focusedWindow) delete focusedWindow.focusKey;

  // Package button — always enabled; click handler shows toast if no files
  const packageBtn = $('#btn-package');
  packageBtn.disabled = false;

  if (!isRenderCurrent()) return;
  await syncExistingAssetsDecisionModal(project);
  if (!isRenderCurrent()) return;
  restoreRendererViewState(viewState);
  return { authoritative: authoritative && renderRequestId === fileWorkspaceRenderRequestId &&
    workspaceRequestId === assetWorkspaceRequestId && isRenderCurrent(),
    workspace: assetWorkspace, requestId: workspaceRequestId };
}

function isAuthoritativeWorkspaceRefresh(result, projectId) {
  return result?.authoritative === true && result.workspace === state.assetWorkspace &&
    result.workspace?.projectId === projectId && result.requestId === assetWorkspaceRequestId &&
    result.requestId === assetWorkspaceLoadedRequestId;
}

function getAssetReviewExclusionKey(file) {
  if (!file || typeof file !== 'object') return null;
  if (file.embedded === true && file.source === 'scan-on-save-embedded') {
    const parentPsd = typeof file.parentPsd === 'string'
      ? file.parentPsd.trim().replace(/\/+$/, '').toLowerCase()
      : '';
    const embeddedIndex = Number.isInteger(file.embeddedIndex) ? file.embeddedIndex : '';
    const originalName = typeof file.embeddedOriginalName === 'string' ? file.embeddedOriginalName : '';
    const fallbackName = typeof file.name === 'string' ? file.name : '';
    if (parentPsd) return `embedded-psd:${parentPsd}:${embeddedIndex}:${originalName || fallbackName}`;
  }
  if (typeof file.fileId === 'string' && file.fileId) return file.fileId;
  return typeof file.path === 'string' && file.path ? file.path : null;
}

function getExistingAssetsForDecision(project) {
  if (!project || typeof project !== 'object') return [];
  const workspace = state.assetWorkspace?.projectId === project.id ? state.assetWorkspace : null;
  return [...(workspace?.files || []), ...(workspace?.pendingFiles || [])].filter(file => (
    file && file.assetOrigin === 'existing' && file.protectedSource !== true
  ));
}

function getPendingDecisionTarget(file) {
  if (!file || typeof file !== 'object') return null;
  return getFileVisualIdentity(file) || (
    typeof file.path === 'string' && file.path ? file.path : null
  );
}

function getPendingDecisionStableKey(file) {
  if (!file || typeof file !== 'object') return null;
  return getFileVisualIdentity(file) || (
    typeof file.fileId === 'string' && file.fileId ? file.fileId : null
  ) || (
    typeof file.path === 'string' && file.path ? file.path : null
  );
}

function getVisiblePendingAssetEntries(project) {
  if (!project || typeof project !== 'object') return [];
  const excluded = new Set(project.excludedAssetKeys || []);
  return (project.pendingFiles || [])
    .map((rawFile, sourceIndex) => ({ rawFile, sourceIndex }))
    .filter(({ rawFile }) => (
      rawFile && !excluded.has(getAssetReviewExclusionKey(rawFile))
    ));
}

// Null marks an ambiguous identity. Never choose a row by DOM order.
function uniqueIndex(items, keyOf) {
  const index = new Map();
  items.forEach((item, position) => {
    const key = keyOf(item, position);
    if (key != null) index.set(key, index.has(key) ? null : item);
  });
  return index;
}

function firstIndex(items, keyOf) {
  const index = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!index.has(key)) index.set(key, item);
  }
  return index;
}

function pendingPresentationLookup(presentations) {
  const identities = uniqueIndex(presentations, getPendingDecisionStableKey);
  const positions = firstIndex(presentations, file => file.sourceIndex);
  return (rawFile, sourceIndex) => {
    const key = getPendingDecisionStableKey(rawFile);
    return (key && identities.get(key)) || positions.get(sourceIndex) || null;
  };
}

function composePendingReviewFiles(project, presentedPendingFiles) {
  const presentations = Array.isArray(presentedPendingFiles)
    ? presentedPendingFiles.filter(file => file.excluded !== true)
    : [];
  const presentationFor = pendingPresentationLookup(presentations);
  // Compose once against authoritative raw entries; filtering must reuse these
  // objects rather than attempt to rebind a cloned presentation by its name.
  return getVisiblePendingAssetEntries(project).map(({ rawFile, sourceIndex }) => {
    const presentation = presentationFor(rawFile, sourceIndex);
    const file = presentation
      ? { ...rawFile, ...presentation }
      : { ...rawFile, protectedSource: true, visualIdentity: null, sourceName: null };
    rendererFallbackItemKeys.set(file, getRendererItemKey(rawFile));
    return file;
  });
}

function getPendingAssetsForBatchDecision(project) {
  if (!project || typeof project !== 'object') return [];
  const pending = getVisiblePendingAssetEntries(project).filter(({ rawFile }) => (
    getPendingCaptureState(rawFile) === 'pending'
  ));
  const workspace = state.assetWorkspace?.projectId === project.id ? state.assetWorkspace : null;
  const presentations = Array.isArray(workspace?.pendingFiles)
    ? workspace.pendingFiles.filter(file => file.excluded !== true)
    : [];

  const presentationFor = pendingPresentationLookup(presentations);
  return pending.map(({ rawFile, sourceIndex }) => {
    const presentation = presentationFor(rawFile, sourceIndex);
    const file = presentation
      ? { ...rawFile, ...presentation }
      : rawFile;
    return {
      rawFile,
      file,
      target: getPendingDecisionTarget(file) || getPendingDecisionTarget(rawFile),
      stableTarget: getPendingDecisionStableKey(rawFile),
    };
  });
}

function getAssetCountLabel(count) {
  return `${count} asset${count === 1 ? '' : 's'}`;
}

function getPendingDecisionLabel(decision) {
  return decision === 'include' ? 'included' : 'excluded';
}

// Row [+] and [x] share the batch reservation, so a row and a batch can never
// submit at once. Retained virtual rows are reconciled here with the batch.
function syncPendingRowDecisionControls(blocked) {
  for (const button of document.querySelectorAll('.pending-row-action')) {
    button.disabled = !!blocked;
  }
}

function updateAssetReviewBatchControls(project, existingAssets, includedExistingCount, projectionUnavailable = false) {
  const includeAll = $('#btn-include-all-existing');
  const skipAll = $('#btn-skip-all-existing');
  if (!includeAll && !skipAll) return;

  const excluded = new Set(project?.excludedAssetKeys || []);
  const visiblePending = (project?.pendingFiles || []).filter(file => (
    file && !excluded.has(getAssetReviewExclusionKey(file))
  ));
  const pendingCandidates = getPendingAssetsForBatchDecision(project);
  const hasPendingReviewSurface = visiblePending.length > 0;
  const batch = $('#asset-review-batch-controls');
  const slot = hasPendingReviewSurface ? $('#pending-batch-slot') : $('#existing-batch-slot');
  if (batch && slot && batch.parentElement !== slot) slot.appendChild(batch);
  $('#existing-batch-slot')?.classList.toggle('hidden', hasPendingReviewSurface);
  const eligiblePendingCount = pendingCandidates.filter(candidate => candidate.target).length;
  const unavailable = !project || accountStatus.canUseWorkspace === false;
  const busy = !unavailable && rendererActionsInFlight.has(`asset-review-batch:${project.id}`);
  const controls = $('.asset-panel-actions');
  if (controls) {
    controls.setAttribute('aria-label', hasPendingReviewSurface ? 'Review Before Packaging controls' : 'Existing Assets controls');
  }

  // Include All (N) and Exclude All (N) count and act only on rows marked
  // "Include or Exclude"; with none, both are hidden rather than disabled.
  const assetCount = getAssetCountLabel(eligiblePendingCount);
  const hidePendingBatch = hasPendingReviewSurface && eligiblePendingCount === 0;
  if (includeAll) {
    const allIncluded = existingAssets.length > 0 && includedExistingCount === existingAssets.length;
    includeAll.textContent = hasPendingReviewSurface ? `Include All (${eligiblePendingCount})` : (allIncluded ? 'All Existing Included' : 'Include All Existing');
    includeAll.setAttribute('aria-label', hasPendingReviewSurface ? `Include ${assetCount}` : (allIncluded ? 'All existing assets are already included' : 'Include all existing assets'));
    includeAll.title = !hasPendingReviewSurface && allIncluded ? 'All existing assets are already included.' : '';
    includeAll.classList.toggle('hidden', hidePendingBatch);
    includeAll.disabled = unavailable || projectionUnavailable || busy || (hasPendingReviewSurface
      ? eligiblePendingCount === 0
      : existingAssets.length === 0 || includedExistingCount === existingAssets.length);
  }
  if (skipAll) {
    skipAll.textContent = hasPendingReviewSurface ? `Exclude All (${eligiblePendingCount})` : 'Exclude All Existing';
    skipAll.setAttribute('aria-label', hasPendingReviewSurface ? `Exclude ${assetCount}` : 'Exclude all existing assets');
    skipAll.classList.toggle('hidden', hidePendingBatch);
    skipAll.disabled = unavailable || projectionUnavailable || busy || (hasPendingReviewSurface
      ? eligiblePendingCount === 0
      : existingAssets.length === 0 || includedExistingCount === 0);
  }
  syncPendingRowDecisionControls(unavailable || projectionUnavailable || busy);
  for (const button of [includeAll, skipAll].filter(Boolean)) {
    button.setAttribute('aria-busy', String(busy));
    button.classList.toggle('is-action-busy', busy);
    if (button.dataset) delete button.dataset.actionIdleLabel;
  }
  const reason = $('#asset-review-batch-reason');
  if (reason) {
    let message = '';
    if (unavailable) message = accountStatus.canUseWorkspace === false
      ? 'Sign in to review assets.' : 'Select a project to review assets.';
    else if (busy) message = 'Updating assets. Wait for this action to finish.';
    else if (projectionUnavailable) message = 'Current asset review is unavailable. Review the current project again before using bulk actions.';
    else if (hasPendingReviewSurface) {
      if (pendingCandidates.length > 0 && eligiblePendingCount === 0) {
        message = 'Crate cannot identify which files to update. Include All and Exclude All are unavailable.';
      } else if (eligiblePendingCount > 0 && eligiblePendingCount < visiblePending.length) {
        // With Needs Save rows present, the Needs Save alert explains those rows,
        // so this line names the rows the buttons act on by their visible label.
        message = getNeedsSaveFiles(visiblePending).length
          ? 'Include All and Exclude All apply only to rows marked Include or Exclude.'
          : 'Include All and Exclude All apply only to eligible review items. Other items stay unchanged.';
      }
    } else if (existingAssets.length === 0) message = 'No existing assets.';
    else if (includedExistingCount === existingAssets.length) message = 'All existing assets are already included.';
    else if (includedExistingCount === 0) message = 'No existing assets are included.';
    reason.textContent = message;
    reason.classList.toggle('hidden', !message);
  }
}

function captureAssetReviewBatchProjection(project, workspace, requestId) {
  return { project, workspace, requestId, status: project.status,
    account: accountWorkspaceEpoch, selection: projectSelectionEpoch, generation: assetWorkspaceRequestGeneration };
}

function getCurrentAssetReviewBatchWorkspace(project) {
  const receipt = assetReviewBatchProjection, workspace = state.assetWorkspace;
  if (!project || !receipt || receipt.project !== project || receipt.workspace !== workspace ||
      state.projects.find(item => item.id === project.id) !== project || state.selectedProjectId !== project.id ||
      assetWorkspaceProjectSnapshot !== project || workspace?.projectId !== project.id ||
      receipt.status !== project.status || receipt.account !== accountWorkspaceEpoch ||
      receipt.selection !== projectSelectionEpoch || receipt.generation !== assetWorkspaceRequestGeneration ||
      !receipt.requestId || receipt.requestId !== assetWorkspaceRequestId ||
      receipt.requestId !== assetWorkspaceLoadedRequestId || accountStatus.canUseWorkspace === false ||
      displayOnlyAssetWorkspaces.has(workspace) || !Array.isArray(workspace.files)) return null;
  return workspace;
}

function restoreAssetReviewBatchControls(project) {
  const workspace = getCurrentAssetReviewBatchWorkspace(project);
  const files = workspace?.files || [];
  const existingAssets = files.filter(file => (
    file && file.assetOrigin === 'existing' && file.protectedSource !== true && file.projectRole !== 'source'
  ));
  const includedExistingCount = existingAssets.filter(file => (typeof file.included === 'boolean' ? file.included : file.excluded !== true)).length;
  updateAssetReviewBatchControls(project, existingAssets, includedExistingCount, !workspace);
}

function reconcileCurrentAssetReviewBatchControls() {
  restoreAssetReviewBatchControls(accountStatus.canUseWorkspace === false ? null
    : state.projects.find(item => item.id === state.selectedProjectId));
}

function getExistingAssetsDecisionFocusableElements() {
  return ['btn-skip-existing-assets', 'btn-include-existing-assets']
    .map(id => $(`#${id}`))
    .filter(element => element && !element.disabled);
}

function setExistingAssetsDecisionButtonsDisabled(disabled) {
  for (const id of ['btn-skip-existing-assets', 'btn-include-existing-assets']) {
    const button = $(`#${id}`);
    if (button) button.disabled = disabled;
  }
}

function handleExistingAssetsDecisionKeydown(event) {
  const modal = $('#modal-existing-assets');
  if (!modal || modal.classList.contains('hidden') || event.key !== 'Tab') return;
  const focusable = getExistingAssetsDecisionFocusableElements();
  if (focusable.length === 0) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const activeIndex = focusable.indexOf(document.activeElement);
  const movingBeforeFirst = event.shiftKey && activeIndex <= 0;
  const movingPastLast = !event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1);
  if (!movingBeforeFirst && !movingPastLast) return;
  event.preventDefault();
  focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
}

let existingAssetsDecisionPaintedKey = null;
// PR #385 (relay 1): a decision asked for by a Package click continues to
// Package Review once it is made.
let existingAssetsDecisionContinuesPackage = null;
function hideExistingAssetsDecisionModal({ restoreFocus = true } = {}) {
  const modal = $('#modal-existing-assets');
  if (!modal) return;
  // Correction 1 (F1, Neon): a closed prompt keeps no painted batch and no
  // pending continuation into Package.
  existingAssetsDecisionPaintedKey = null;
  existingAssetsDecisionContinuesPackage = null;
  modal.classList.add('hidden');
  modal.removeEventListener('keydown', handleExistingAssetsDecisionKeydown);
  releaseModalLease('modal-existing-assets', existingAssetsModalSessionId);
  existingAssetsModalSessionId = null;
  existingAssetsModalProjectId = null;
  existingAssetsModalSelectionEpoch = null;
  setModalBackgroundState(false);
  if (restoreFocus && existingAssetsDecisionOpener && typeof existingAssetsDecisionOpener.focus === 'function') {
    existingAssetsDecisionOpener.focus();
  }
  existingAssetsDecisionOpener = null;
}

async function ensureProjectAssetWorkspace(project, { allowDisplayFallback = true } = {}) {
  if (!project || !project.id) return null;
  if (state.selectedProjectId !== project.id) return null;
  const requestGeneration = assetWorkspaceRequestGeneration;
  if (
    state.assetWorkspace?.projectId === project.id &&
    assetWorkspaceProjectSnapshot === project &&
    (getCurrentAssetReviewBatchWorkspace(project) ||
      (allowDisplayFallback === true && displayOnlyAssetWorkspaces.has(state.assetWorkspace) &&
        displayOnlyAssetWorkspaceProvenance?.workspace === state.assetWorkspace &&
        displayOnlyAssetWorkspaceProvenance.requestId === assetWorkspaceRequestId &&
        displayOnlyAssetWorkspaceProvenance.project === project &&
        state.projects.find(item => item.id === project.id) === project &&
        displayOnlyAssetWorkspaceProvenance.account === accountWorkspaceEpoch &&
        displayOnlyAssetWorkspaceProvenance.selection === projectSelectionEpoch &&
        displayOnlyAssetWorkspaceProvenance.generation === requestGeneration)) &&
    (allowDisplayFallback || !displayOnlyAssetWorkspaces.has(state.assetWorkspace))
  ) return state.assetWorkspace;
  if (typeof window.crate?.getAssetWorkspace !== 'function') return null;
  const requestId = ++assetWorkspaceRequestId;
  assetReviewBatchProjection = null;
  reconcileCurrentAssetReviewBatchControls();
  const account = accountWorkspaceEpoch, selection = projectSelectionEpoch, status = project.status;
  try {
    const workspace = await window.crate.getAssetWorkspace(project.id);
    if (
      requestId !== assetWorkspaceRequestId ||
      account !== accountWorkspaceEpoch || selection !== projectSelectionEpoch || project.status !== status ||
      state.projects.find(item => item.id === project.id) !== project ||
      requestGeneration !== assetWorkspaceRequestGeneration ||
      state.selectedProjectId !== project.id
    ) return null;
    if (!workspace || workspace.projectId !== project.id) return null;
    state.assetWorkspace = workspace;
    assetWorkspaceLoadedRequestId = requestId;
    assetWorkspaceProjectSnapshot = project;
    assetReviewBatchProjection = captureAssetReviewBatchProjection(project, workspace, requestId);
    restoreAssetReviewBatchControls(project);
    watchCoveragePresentation = captureWatchCoveragePresentation(project, workspace);
    return workspace;
  } catch (error) {
    logRendererError('asset workspace unavailable', error);
    return null;
  }
}

// Correction 1 (F1): main decides when the Existing Assets choice can be shown
// (no first Figma import owed or running, no provisional rows).  The renderer
// presents it only from a workspace it loaded from main (never a display-only
// fallback) that says presentable and carries the batch key.  Returns the
// decision presentation, or null.
function getPresentableExistingAssetsDecision(project, workspace) {
  if (!project || !workspace || workspace.projectId !== project.id || displayOnlyAssetWorkspaces.has(workspace)) return null;
  const decision = workspace.existingAssetsDecision;
  return decision?.presentable === true && typeof decision.key === 'string' && decision.key ? decision : null;
}

async function showExistingAssetsDecisionModal(project, packageRequestId = null) {
  const modal = $('#modal-existing-assets');
  if (!modal || !project) return false;
  const lease = claimModalLease('modal-existing-assets');
  if (!lease) return false;
  const sessionId = lease.sessionId;
  let modalSessionCommitted = false;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrentPackageRequest = () => (
    (packageRequestId === null || packageReviewRequestId === packageRequestId) &&
    state.selectedProjectId === project.id &&
    projectSelectionEpoch === selectionEpoch &&
    isCurrentModalLease('modal-existing-assets', sessionId)
  );
  try {
    if (!isCurrentPackageRequest()) return false;
    const workspace = await ensureProjectAssetWorkspace(project, { allowDisplayFallback: false });
    if (!workspace) return false;
    if (!isCurrentPackageRequest()) return false;
    // Correction 1 (F1): the one gate for every entry point.
    const decision = state.assetWorkspace === workspace ? getPresentableExistingAssetsDecision(project, workspace) : null;
    if (!decision) return false;
    const assets = getExistingAssetsForDecision(project);
    if (assets.length === 0) return false;
    // PR #385 (D-11): the batch painted here is the one a choice applies to.
    existingAssetsDecisionPaintedKey = decision.key;
    existingAssetsDecisionContinuesPackage = packageRequestId !== null
      ? { projectId: project.id, selectionEpoch }
      : null;

    if (modal.classList.contains('hidden')) {
      existingAssetsDecisionOpener = document.activeElement;
    }
    existingAssetsModalProjectId = project.id;
    const decisionInFlightForProject = existingAssetsDecisionRequest &&
      existingAssetsDecisionRequest.projectId === project.id &&
      existingAssetsDecisionRequest.selectionEpoch === selectionEpoch;
    const sourceFile = (state.assetWorkspace?.files || []).find(file => file.protectedSource === true || file.projectRole === 'source');
    const sourcePresentation = getFileAppPresentation(sourceFile, project);
    const sourceLabel = $('#existing-assets-modal-source');
    if (sourceLabel) {
      const sourceAppLabel = sourcePresentation.family === 'generic'
        ? sanitizeRendererSourceName(sourceFile?.sourceName)
        : sourcePresentation.label;
      sourceLabel.textContent = sourceFile
        ? `${sourceAppLabel ? `${sourceAppLabel} · ` : ''}${sourceFile.name}`
        : 'Working file';
    }
    $('#existing-assets-modal-title').textContent = `${assets.length} existing asset${assets.length === 1 ? '' : 's'} found`;
    const skippedCount = assets.filter(file => file.excluded === true).length;
    $('#existing-assets-modal-count').textContent = skippedCount > 0
      ? `${skippedCount} of these assets currently excluded. This choice applies to all existing assets in the project.`
      : 'Include or exclude all existing assets in this project.';
    const list = $('#existing-assets-modal-list');
    list.innerHTML = '';
    for (const file of assets.slice(0, 4)) {
      const item = document.createElement('div');
      item.className = 'existing-assets-modal-item';
      item.setAttribute('role', 'listitem');
      item.appendChild(createFileVisual(project.id, file));
      const name = document.createElement('span');
      name.className = 'existing-assets-modal-name';
      name.textContent = file.name || 'Untitled asset';
      name.title = name.textContent;
      item.appendChild(name);
      appendAppOriginLabel(item, file, project);
      list.appendChild(item);
    }
    if (assets.length > 4) {
      const more = document.createElement('div');
      more.className = 'existing-assets-modal-more';
      more.textContent = `+ ${assets.length - 4} more`;
      list.appendChild(more);
    }

    setModalBackgroundState(true);
    modal.classList.remove('hidden');
    existingAssetsModalSessionId = sessionId;
    existingAssetsModalSelectionEpoch = selectionEpoch;
    modal.removeEventListener('keydown', handleExistingAssetsDecisionKeydown);
    modal.addEventListener('keydown', handleExistingAssetsDecisionKeydown);
    setExistingAssetsDecisionButtonsDisabled(!!decisionInFlightForProject);
    ($('#btn-include-existing-assets') || modal).focus();
    modalSessionCommitted = true;
    return true;
  } finally {
    // A stale callback may finish after a close, project switch, or newer
    // same-project request.  Release only the lease this callback claimed;
    // a newer session with the same modal ID must remain authoritative.
    if (!modalSessionCommitted) releaseModalLease('modal-existing-assets', sessionId);
  }
}

async function syncExistingAssetsDecisionModal(project) {
  const requiresDecision = project && project.assetBaseline && project.assetBaseline.status === 'decision-required';
  if (!requiresDecision) {
    if (existingAssetsModalProjectId) hideExistingAssetsDecisionModal();
    return;
  }
  const modal = $('#modal-existing-assets');
  if (existingAssetsModalProjectId === project.id && !modal.classList.contains('hidden')) {
    // Correction 1 (F1): an open prompt closes once main stops presenting the
    // choice (a Figma link added, a first import starting), unless a choice
    // for this project is in flight.
    const decisionInFlight = () => existingAssetsDecisionRequest?.projectId === project.id;
    if (decisionInFlight()) return;
    const workspace = await ensureProjectAssetWorkspace(project, { allowDisplayFallback: false });
    if (!workspace || state.assetWorkspace !== workspace) return;
    if (existingAssetsModalProjectId !== project.id || modal.classList.contains('hidden') || decisionInFlight()) return;
    if (!getPresentableExistingAssetsDecision(project, workspace)) hideExistingAssetsDecisionModal();
    return;
  }
  await showExistingAssetsDecisionModal(project);
}

async function submitExistingAssetsDecision(decision, { openReview = false } = {}) {
  if (!existingAssetsModalProjectId) return false;
  const projectId = existingAssetsModalProjectId;
  const modalSelectionEpoch = existingAssetsModalSelectionEpoch;
  const modalSessionId = existingAssetsModalSessionId;
  if (
    $('#modal-existing-assets')?.classList.contains('hidden') ||
    state.selectedProjectId !== projectId ||
    modalSelectionEpoch === null ||
    modalSelectionEpoch !== projectSelectionEpoch
    || !isCurrentModalLease('modal-existing-assets', modalSessionId)
  ) return false;
  if (
    existingAssetsDecisionRequest &&
    existingAssetsDecisionRequest.projectId === projectId &&
    existingAssetsDecisionRequest.selectionEpoch === modalSelectionEpoch
  ) return false;
  const request = { projectId, selectionEpoch: modalSelectionEpoch };
  const isCurrentDecision = () => (
    state.selectedProjectId === projectId &&
    projectSelectionEpoch === modalSelectionEpoch &&
    existingAssetsModalProjectId === projectId &&
    existingAssetsModalSelectionEpoch === modalSelectionEpoch &&
    existingAssetsModalSessionId === modalSessionId &&
    isCurrentModalLease('modal-existing-assets', modalSessionId) &&
    existingAssetsDecisionRequest === request
  );
  existingAssetsDecisionRequest = request;
  const buttons = getExistingAssetsDecisionFocusableElements();
  buttons.forEach(button => { button.disabled = true; });
  try {
    if (!isCurrentDecision()) return false;
    // PR #385 (D-11): the key of the batch this dialog painted.
    const populationKey = existingAssetsDecisionPaintedKey;
    const result = populationKey
      ? await window.crate.setExistingAssetsDecision(projectId, decision, populationKey)
      : await window.crate.setExistingAssetsDecision(projectId, decision);
    if (!isCurrentDecision()) return false;
    if (!result || !result.success) {
      showToast('Crate could not save that choice. Try again.');
      // Correction 1 (F1): main no longer presents this choice; the prompt
      // closes rather than trapping the user.
      if (result?.error === 'asset_baseline_decision_deferred') hideExistingAssetsDecisionModal();
      return false;
    }
    state.projects = await getAccountCurrentProjects();
    if (!isCurrentDecision()) return false;
    const continuePackage = existingAssetsDecisionContinuesPackage &&
      existingAssetsDecisionContinuesPackage.projectId === projectId &&
      existingAssetsDecisionContinuesPackage.selectionEpoch === modalSelectionEpoch;
    existingAssetsDecisionContinuesPackage = null;
    hideExistingAssetsDecisionModal();
    if (state.selectedProjectId === projectId && isFilesTabActive()) {
      await renderFiles();
      if (openReview) openAssetReviewWorkspace();
    } else if (document.querySelector('#tab-projects')?.classList.contains('active')) {
      renderProjects();
    }
    if (continuePackage && state.selectedProjectId === projectId && projectSelectionEpoch === modalSelectionEpoch) {
      await showPackageModal({ opener: $('#btn-package') });
    }
    return true;
  } catch (error) {
    logRendererError('existing assets decision failed', error);
    if (isCurrentDecision()) showToast('Crate could not save that choice. Try again.');
    return false;
  } finally {
    if (existingAssetsDecisionRequest === request) {
      const restoreAttemptedChoice = isCurrentDecision();
      existingAssetsDecisionRequest = null;
      if (existingAssetsModalProjectId === projectId) {
        setExistingAssetsDecisionButtonsDisabled(false);
        if (restoreAttemptedChoice) {
          ($(`#btn-${decision}-existing-assets`) || $('#modal-existing-assets'))?.focus();
        }
      }
    }
  }
}

// A focused batch button is disabled while busy and hidden when nothing is
// left to decide; either drops focus to <body>. Return it to the button when it
// is usable again, otherwise to the section title.
function captureBatchControlFocus(button) {
  return { button, focused: !!button && document.activeElement === button };
}

function restoreBatchControlFocus(snapshot) {
  if (!snapshot?.focused || hasModalInteraction()) return null;
  const current = document.activeElement;
  if (current && current !== document.body && current !== snapshot.button && current.isConnected) return null;
  const usable = element => !!element && element.isConnected && !element.disabled &&
    !element.closest?.('.hidden, .filtered-out');
  let target = usable(snapshot.button) ? snapshot.button : null;
  if (!target) {
    target = ['pending-header', 'asset-review-heading', 'project-file-heading']
      .map(id => $(`#${id}`))
      .find(element => element?.isConnected && !element.closest?.('.hidden, .filtered-out')) || null;
    if (target && target.getAttribute?.('tabindex') == null) target.setAttribute('tabindex', '-1');
  }
  target?.focus?.({ preventScroll: true });
  return target;
}

async function submitExistingAssetsBatchDecision(decision) {
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  if (!project || !['include', 'skip'].includes(decision)) return false;
  if (rendererActionsInFlight.has(`asset-review-batch:${project.id}`)) return undefined;
  if (!getCurrentAssetReviewBatchWorkspace(project)) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  const accountEpoch = accountWorkspaceEpoch;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrent = () => accountWorkspaceEpoch === accountEpoch &&
    projectSelectionEpoch === selectionEpoch && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace !== false;
  if (!isCurrent()) return false;
  const buttons = [$('#btn-include-all-existing'), $('#btn-skip-all-existing')].filter(Boolean);
  const clickedButton = decision === 'include' ? $('#btn-include-all-existing') : $('#btn-skip-all-existing');
  const batchFocus = captureBatchControlFocus(clickedButton);
  const result = await runRendererAction(`asset-review-batch:${project.id}`, clickedButton, 'Updating…', async () => {
    buttons.forEach(button => { button.disabled = true; });
    restoreAssetReviewBatchControls(project);
    try {
      // PR #385 (D-11): the key of the batch the workspace painted.
      const populationKey = state.assetWorkspace?.projectId === project.id
        ? state.assetWorkspace?.existingAssetsDecision?.key || null
        : null;
      const result = populationKey
        ? await window.crate.setExistingAssetsDecision(project.id, decision, populationKey)
        : await window.crate.setExistingAssetsDecision(project.id, decision);
      if (!isCurrent()) return false;
      if (!result || result.success !== true) {
        showToast('Crate could not update Existing Assets. Try again.');
        return false;
      }
      const projects = await getAccountCurrentProjects();
      if (!isCurrent()) return false;
      state.projects = projects;
      await renderFiles();
      if (!isCurrent()) return false;
      showToast(decision === 'include' ? 'Existing assets included' : 'Existing assets excluded');
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      logRendererError('existing assets batch decision failed', error);
      showToast('Crate could not update Existing Assets. Try again.');
      return false;
    }
  }, clickedButton?.textContent || null, () => {
    reconcileCurrentAssetReviewBatchControls();
    if (isCurrent()) restoreBatchControlFocus(batchFocus);
  });
  return result;
}

function getPendingFilesFromDecisionResult(result, decision) {
  if (decision === 'include') return Array.isArray(result?.pendingFiles) ? result.pendingFiles : null;
  return Array.isArray(result) ? result : null;
}

// One Needs Review decision through the existing accept/reject IPC. It counts
// as applied only when the reply no longer lists the candidate.
async function applyPendingAssetDecision(project, candidate, decision) {
  const result = decision === 'include'
    ? await window.crate.acceptPending(project.id, candidate.target)
    : await window.crate.rejectPending(project.id, candidate.target);
  const remainingPendingFiles = getPendingFilesFromDecisionResult(result, decision);
  const candidateTargets = new Set([candidate.target, candidate.stableTarget].filter(Boolean));
  return Array.isArray(remainingPendingFiles) && !remainingPendingFiles.some(file => (
    candidateTargets.has(getPendingDecisionStableKey(file))
  ));
}

// Per-row [+] / [x] under Needs Review: the same guards and IPC as the batch,
// for exactly one "Include or Exclude" row.
async function submitPendingAssetDecision(decision, projectId, rowTarget, button) {
  const project = state.projects.find(item => item.id === projectId);
  if (!project || !['include', 'skip'].includes(decision) || !rowTarget) return false;
  if (rendererActionsInFlight.has(`asset-review-batch:${project.id}`)) return undefined;
  if (!getCurrentAssetReviewBatchWorkspace(project)) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  // Rows can outlive a refresh; resolve the decision from current state only.
  const matches = getPendingAssetsForBatchDecision(project).filter(candidate => (
    candidate.target && candidate.target === rowTarget
  ));
  if (matches.length !== 1) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  const [candidate] = matches;
  const displayName = candidate.file?.name || candidate.rawFile?.name || 'Asset';
  const accountEpoch = accountWorkspaceEpoch;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrent = () => accountWorkspaceEpoch === accountEpoch &&
    projectSelectionEpoch === selectionEpoch && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace !== false;
  if (!isCurrent()) return false;
  const focus = captureRowActionFocus(button, decision === 'include' ? 'include' : 'exclude');
  return runRendererAction(`asset-review-batch:${project.id}`, null, null, async () => {
    restoreAssetReviewBatchControls(project);
    try {
      const applied = await applyPendingAssetDecision(project, candidate, decision);
      if (!isCurrent()) return false;
      const projects = await getAccountCurrentProjects();
      if (!isCurrent()) return false;
      state.projects = projects;
      await renderFiles();
      if (!isCurrent()) return false;
      showToast(applied
        ? `${displayName} ${getPendingDecisionLabel(decision)}`
        : `Crate could not ${decision === 'include' ? 'include' : 'exclude'} ${displayName}. Review the list and try again.`);
      return applied;
    } catch (error) {
      if (!isCurrent()) return false;
      logRendererError('pending asset decision failed', error);
      showToast(`Crate could not ${decision === 'include' ? 'include' : 'exclude'} ${displayName}. Try again.`);
      return false;
    }
  }, null, () => {
    reconcileCurrentAssetReviewBatchControls();
    if (isCurrent()) restoreRowActionFocus(focus);
  });
}

async function submitPendingAssetsBatchDecision(decision, project, pendingCandidates) {
  if (!project || !['include', 'skip'].includes(decision)) return false;
  if (rendererActionsInFlight.has(`asset-review-batch:${project.id}`)) return undefined;
  if (!getCurrentAssetReviewBatchWorkspace(project)) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  const accountEpoch = accountWorkspaceEpoch;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrent = () => accountWorkspaceEpoch === accountEpoch &&
    projectSelectionEpoch === selectionEpoch && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace !== false;
  if (!isCurrent()) return false;
  const buttons = [$('#btn-include-all-existing'), $('#btn-skip-all-existing')].filter(Boolean);
  const clickedButton = decision === 'include' ? $('#btn-include-all-existing') : $('#btn-skip-all-existing');
  const batchFocus = captureBatchControlFocus(clickedButton);
  const result = await runRendererAction(`asset-review-batch:${project.id}`, clickedButton, 'Updating…', async () => {
    buttons.forEach(button => { button.disabled = true; });
    restoreAssetReviewBatchControls(project);
    let appliedCount = 0;
    let failedCount = 0;
    try {
      for (const candidate of pendingCandidates) {
        if (!isCurrent()) return false;
        if (!candidate.target) {
          failedCount += 1;
          continue;
        }

        try {
          const applied = await applyPendingAssetDecision(project, candidate, decision);
          if (!isCurrent()) return false;
          if (applied) appliedCount += 1;
          else failedCount += 1;
        } catch (error) {
          if (!isCurrent()) return false;
          logRendererError('pending asset batch item failed', error);
          failedCount += 1;
        }
      }

      if (!isCurrent()) return false;
      const projects = await getAccountCurrentProjects();
      if (!isCurrent()) return false;
      state.projects = projects;
      await renderFiles();
      if (!isCurrent()) return false;
      const actionLabel = getPendingDecisionLabel(decision);
      if (appliedCount === 0) {
        showToast('No eligible assets were updated. Review the list and try the batch action again.');
      } else if (failedCount > 0) {
        showToast(`${getAssetCountLabel(appliedCount)} ${actionLabel}; ${failedCount} left unchanged`);
      } else {
        showToast(`${getAssetCountLabel(appliedCount)} ${actionLabel}`);
      }
      return appliedCount > 0;
    } catch (error) {
      if (!isCurrent()) return false;
      logRendererError('pending assets batch decision failed', error);
      showToast('Crate could not update the assets. Review the list and try the batch action again.');
      return false;
    }
  }, clickedButton?.textContent || null, () => {
    reconcileCurrentAssetReviewBatchControls();
    if (isCurrent()) restoreBatchControlFocus(batchFocus);
  });
  return result;
}

async function submitAssetReviewBatchDecision(decision) {
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  if (!project || !['include', 'skip'].includes(decision)) return false;
  if (rendererActionsInFlight.has(`asset-review-batch:${project.id}`)) return undefined;
  if (!getCurrentAssetReviewBatchWorkspace(project)) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  const excluded = new Set(project.excludedAssetKeys || []);
  const visiblePending = (project.pendingFiles || []).filter(file => (
    file && !excluded.has(getAssetReviewExclusionKey(file))
  ));
  const pendingCandidates = getPendingAssetsForBatchDecision(project);
  if (visiblePending.length > 0) {
    return submitPendingAssetsBatchDecision(decision, project, pendingCandidates.filter(candidate => candidate.target));
  }
  return submitExistingAssetsBatchDecision(decision);
}

const FILE_VISUAL_DATA_URL_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const FILE_VISUAL_MAX_DATA_URL_LENGTH = 360000;
const FILE_VISUAL_CACHE_CAPACITY = 96;
const FILE_VISUAL_CACHE_TTL_MS = 30000;
const FILE_VISUAL_MAX_CONCURRENCY = 4;
const FILE_VISUAL_MAX_QUEUE = 128;
const fileVisualCache = new Map();
const fileVisualInFlight = new Map();
const fileVisualQueue = [];
const fileVisualDeferred = new Map();
const fileVisualProjectEpochs = new Map();
let fileVisualActiveRequests = 0;
let fileVisualActiveProjectId = null;
let fileVisualPumpScheduled = false;

function getFileVisualIdentity(file) {
  if (!file || typeof file !== 'object') return null;
  return typeof file.visualIdentity === 'string' && file.visualIdentity ? file.visualIdentity : null;
}

function getFileVisualRevision(file) {
  if (!file || typeof file !== 'object') return null;
  return typeof file.visualRevision === 'string' && file.visualRevision ? file.visualRevision : null;
}

function getFileVisualFallbackLabel(file) {
  const ext = getFileExtension(file).replace(/^\./, '').toUpperCase();
  if (!ext) return 'FILE';
  return ext.length > 5 ? ext.slice(0, 5) : ext;
}

function applyResolvedFileVisual(container, result) {
  if (
    !container ||
    !result ||
    !['thumbnail', 'icon'].includes(result.kind) ||
    typeof result.dataUrl !== 'string' ||
    result.dataUrl.length > FILE_VISUAL_MAX_DATA_URL_LENGTH ||
    !FILE_VISUAL_DATA_URL_PATTERN.test(result.dataUrl)
  ) return false;

  const image = document.createElement('img');
  image.className = 'file-visual-image';
  image.alt = '';
  image.setAttribute('aria-hidden', 'true');
  image.src = result.dataUrl;
  container.innerHTML = '';
  container.appendChild(image);
  container.classList.add(`is-${result.kind}`);
  return true;
}

function normalizeFileVisualResult(result) {
  if (
    result && ['thumbnail', 'icon'].includes(result.kind) &&
    typeof result.dataUrl === 'string' &&
    result.dataUrl.length <= FILE_VISUAL_MAX_DATA_URL_LENGTH &&
    FILE_VISUAL_DATA_URL_PATTERN.test(result.dataUrl)
  ) return { kind: result.kind, dataUrl: result.dataUrl };
  return { kind: 'fallback' };
}

function rememberFileVisual(cacheKey, projectId, result, now = Date.now()) {
  fileVisualCache.delete(cacheKey);
  fileVisualCache.set(cacheKey, { projectId, result, expiresAt: now + FILE_VISUAL_CACHE_TTL_MS });
  while (fileVisualCache.size > FILE_VISUAL_CACHE_CAPACITY) {
    const oldest = fileVisualCache.keys().next().value;
    if (oldest === undefined) break;
    fileVisualCache.delete(oldest);
  }
}

function getFileVisualProjectEpoch(projectId) {
  return fileVisualProjectEpochs.get(projectId) || 0;
}

function settleQueuedFileVisualTask(task, result = { kind: 'fallback' }) {
  if (!task || task.settled) return;
  task.settled = true;
  if (fileVisualInFlight.get(task.cacheKey) === task.request) {
    fileVisualInFlight.delete(task.cacheKey);
  }
  task.resolve(result);
}

function cancelQueuedFileVisualTasks(predicate) {
  for (let index = fileVisualQueue.length - 1; index >= 0; index -= 1) {
    const task = fileVisualQueue[index];
    if (!predicate(task)) continue;
    fileVisualQueue.splice(index, 1);
    settleQueuedFileVisualTask(task);
  }
  for (const [cacheKey, task] of fileVisualDeferred) {
    if (!predicate(task)) continue;
    fileVisualDeferred.delete(cacheKey);
    settleQueuedFileVisualTask(task);
  }
}

function invalidateFileVisualProject(projectId) {
  if (!projectId) return;
  fileVisualProjectEpochs.set(projectId, getFileVisualProjectEpoch(projectId) + 1);
  for (const [cacheKey, cached] of fileVisualCache) {
    if (cached.projectId === projectId) fileVisualCache.delete(cacheKey);
  }
  cancelQueuedFileVisualTasks(task => task.projectId === projectId);
}

function setActiveFileVisualProject(projectId) {
  const nextProjectId = typeof projectId === 'string' && projectId ? projectId : null;
  if (fileVisualActiveProjectId === nextProjectId) return;
  const previousProjectId = fileVisualActiveProjectId;
  fileVisualActiveProjectId = nextProjectId;
  if (previousProjectId) invalidateFileVisualProject(previousProjectId);
  cancelQueuedFileVisualTasks(task => task.projectId !== nextProjectId);
  scheduleFileVisualQueuePump();
}

function scheduleFileVisualQueuePump() {
  if (fileVisualPumpScheduled) return;
  fileVisualPumpScheduled = true;
  Promise.resolve().then(() => {
    fileVisualPumpScheduled = false;
    pumpFileVisualQueue();
  });
}

function takeNextFileVisualTask() {
  if (fileVisualQueue.length === 0) return null;
  let prioritizedIndex = -1;
  for (let index = 0; index < fileVisualQueue.length; index += 1) {
    const task = fileVisualQueue[index];
    if (fileVisualActiveProjectId && task.projectId !== fileVisualActiveProjectId) continue;
    if (
      prioritizedIndex < 0 ||
      task.priority < fileVisualQueue[prioritizedIndex].priority
    ) prioritizedIndex = index;
  }
  if (prioritizedIndex < 0) prioritizedIndex = 0;
  return fileVisualQueue.splice(prioritizedIndex >= 0 ? prioritizedIndex : 0, 1)[0] || null;
}

function getHighestPriorityFileVisualTask(tasks) {
  let selectedIndex = -1;
  for (let index = 0; index < tasks.length; index += 1) {
    if (
      selectedIndex < 0 ||
      tasks[index].priority < tasks[selectedIndex].priority
    ) selectedIndex = index;
  }
  return selectedIndex;
}

function promoteDeferredFileVisualTasks() {
  while (fileVisualQueue.length < FILE_VISUAL_MAX_QUEUE && fileVisualDeferred.size > 0) {
    const candidates = [...fileVisualDeferred.values()].filter(task => (
      !fileVisualActiveProjectId || task.projectId === fileVisualActiveProjectId
    ));
    const selectedIndex = getHighestPriorityFileVisualTask(candidates);
    if (selectedIndex < 0) return;
    const task = candidates[selectedIndex];
    fileVisualDeferred.delete(task.cacheKey);
    fileVisualQueue.push(task);
  }
}

function enqueueFileVisualTask(task) {
  if (fileVisualQueue.length < FILE_VISUAL_MAX_QUEUE) {
    fileVisualQueue.push(task);
    return;
  }

  const demotableIndex = fileVisualQueue.reduce((selectedIndex, queuedTask, index) => {
    if (
      selectedIndex < 0 ||
      queuedTask.priority > fileVisualQueue[selectedIndex].priority
    ) return index;
    return selectedIndex;
  }, -1);
  if (demotableIndex >= 0 && task.priority < fileVisualQueue[demotableIndex].priority) {
    const [demoted] = fileVisualQueue.splice(demotableIndex, 1);
    fileVisualDeferred.set(demoted.cacheKey, demoted);
    fileVisualQueue.push(task);
    return;
  }
  fileVisualDeferred.set(task.cacheKey, task);
}

function pumpFileVisualQueue() {
  promoteDeferredFileVisualTasks();
  while (fileVisualActiveRequests < FILE_VISUAL_MAX_CONCURRENCY && fileVisualQueue.length > 0) {
    const task = takeNextFileVisualTask();
    if (!task) return;
    promoteDeferredFileVisualTasks();
    fileVisualActiveRequests += 1;
    Promise.resolve()
      .then(() => window.crate.getFileVisual(task.projectId, task.identity, task.revision))
      .then(normalizeFileVisualResult)
      .catch(error => {
        logRendererError('file visual unavailable', error);
        return { kind: 'fallback' };
      })
      .then(result => {
        const current = task.epoch === getFileVisualProjectEpoch(task.projectId);
        if (current) rememberFileVisual(task.cacheKey, task.projectId, result);
        settleQueuedFileVisualTask(task, current ? result : { kind: 'fallback' });
      })
      .finally(() => {
        fileVisualActiveRequests -= 1;
        if (fileVisualInFlight.get(task.cacheKey) === task.request) {
          fileVisualInFlight.delete(task.cacheKey);
        }
        promoteDeferredFileVisualTasks();
        pumpFileVisualQueue();
      });
  }
}

function requestFileVisual(projectId, identity, revision, priority = null) {
  if (!projectId || !identity || !revision || typeof window.crate?.getFileVisual !== 'function') {
    return Promise.resolve({ kind: 'fallback' });
  }
  const cacheKey = JSON.stringify([projectId, identity, revision]);
  const cached = fileVisualCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    fileVisualCache.delete(cacheKey);
    fileVisualCache.set(cacheKey, cached);
    return Promise.resolve(cached.result);
  }
  if (cached) fileVisualCache.delete(cacheKey);
  if (fileVisualInFlight.has(cacheKey)) return fileVisualInFlight.get(cacheKey);
  let resolveRequest;
  const request = new Promise(resolve => { resolveRequest = resolve; });
  const task = {
    projectId,
    identity,
    revision,
    priority: Number.isFinite(priority) ? priority : 0,
    cacheKey,
    epoch: getFileVisualProjectEpoch(projectId),
    request,
    resolve: resolveRequest,
    settled: false,
  };
  fileVisualInFlight.set(cacheKey, request);
  enqueueFileVisualTask(task);
  if (priority === null) pumpFileVisualQueue();
  else scheduleFileVisualQueuePump();
  return request;
}

function createFileVisual(projectId, file, { priority = 0, loadVisual = true } = {}) {
  const container = document.createElement('span');
  container.className = 'file-visual file-visual-fallback';
  container.setAttribute('aria-hidden', 'true');
  const identity = getFileVisualIdentity(file);
  const revision = getFileVisualRevision(file);

  const badge = document.createElement('span');
  badge.className = 'file-visual-badge';
  badge.textContent = getFileVisualFallbackLabel(file);
  container.appendChild(badge);

  if (!loadVisual || !projectId || !identity || !revision || file?.bytesDeferred === true) return container;
  requestFileVisual(projectId, identity, revision, priority).then(result => applyResolvedFileVisual(container, result));
  return container;
}

function appendFileStatusBadge(row, label, className, title) {
  const badge = document.createElement('span');
  badge.className = `file-status-badge ${className}`;
  badge.textContent = label;
  if (title) badge.title = title;
  row.appendChild(badge);
}

function appendFigmaSourceStatusTrigger(row, project, file, badge) {
  const button = document.createElement('button');
  button.type = 'button';
  const busy = isFigmaProjectScanInFlight(project.id);
  button.className = `file-status-badge ${badge.className} figma-scan-trigger${busy ? ' is-checking' : ''}`;
  button.setAttribute('data-project-id', project.id);
  button.setAttribute('data-idle-label', badge.label);
  button.textContent = busy ? 'Checking…' : badge.label;
  button.disabled = busy;
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
  const actionTitle = getFigmaActionableBadgeTitle(file, badge);
  if (actionTitle) button.title = actionTitle;
  const fileName = file && file.name ? file.name : 'Figma file';
  button.setAttribute('aria-label', `${badge.label} — check ${fileName} now`);
  button.addEventListener('click', (event) => {
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    triggerFigmaProjectScan(project);
  });
  row.appendChild(button);
}

async function triggerFigmaProjectScan(project) {
  const projectId = project && typeof project.id === 'string' ? project.id : '';
  if (!projectId || project.status !== 'watching') return null;
  if (typeof window === 'undefined' || typeof window.crate?.scanFigmaProject !== 'function') return null;
  if (isFigmaProjectScanInFlight(projectId)) return null;

  figmaInlineScanOwners.add(projectId);
  setFigmaProjectScanInFlight(projectId, true);
  let keepInFlight = false;
  try {
    const result = await window.crate.scanFigmaProject(projectId);
    if (result && result.inFlight === true && result.skipped === true) {
      keepInFlight = state.figmaScanInFlight === true;
      return result;
    }
    if (result && result.rateLimited === true) {
      applyFigmaScanProgress({
        projectId,
        phase: 'waiting',
        retryAt: Number.isSafeInteger(result.retryAt) ? result.retryAt : null,
      });
      return result;
    }
    if (result && result.success === false) {
      showToast(result.error || 'Figma scan could not finish. Try again.');
    }
    return result;
  } catch (_) {
    showToast('Figma scan could not finish. Try again.');
    return null;
  } finally {
    figmaInlineScanOwners.delete(projectId);
    if (!keepInFlight) setFigmaProjectScanInFlight(projectId, false);
  }
}

// One square control for every asset [+] and [x]: a 28px native button around
// a 22px visible box. Always visible, no hover text; the aria-label names it.
function createRowIconButton(kind, label, className = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `row-icon-button row-action-${kind}${className ? ` ${className}` : ''}`;
  button.dataset.rowAction = kind;
  button.setAttribute('aria-label', label);
  // The glyph is drawn in CSS (two 1.5px strokes), so the button has no text.
  const box = document.createElement('span');
  box.className = 'row-icon-box';
  box.setAttribute('aria-hidden', 'true');
  button.appendChild(box);
  return button;
}

// Per-row decisions re-render keyed (often virtual) lists. Keep focus in the
// list: the same row's new control, else the same control on the next row,
// else the section title. Never let it fall back to <body>.
const ROW_ACTION_LIST_HEADINGS = {
  'pending-file-list': 'pending-header',
  'existing-assets-list': 'existing-assets-heading',
  'added-assets-list': 'added-assets-heading',
  'working-assets-list': 'working-assets-heading',
  'project-file-list': 'project-file-heading',
};

function captureRowActionFocus(button, kind) {
  const row = button?.closest?.('[data-render-key]') || null;
  const list = row?.parentElement || null;
  const owner = list && !list.id ? list.closest?.('[data-render-key]') : null;
  const virtualIndex = Number.parseInt(row?.dataset?.assetIndex, 10);
  return {
    kind,
    button: button || null,
    key: row?.dataset?.renderKey || null,
    index: Number.isFinite(virtualIndex) ? virtualIndex : Array.from(list?.children || []).indexOf(row),
    listId: list?.id || null,
    ownerKey: owner?.dataset?.renderKey || null,
    ownerListId: owner?.parentElement?.id || null,
    headingId: ROW_ACTION_LIST_HEADINGS[list?.id || owner?.parentElement?.id] ||
      list?.closest?.('section[aria-labelledby]')?.getAttribute('aria-labelledby') || null,
  };
}

function resolveRowActionFocusList(snapshot) {
  if (snapshot.listId) return $(`#${snapshot.listId}`);
  if (!snapshot.ownerKey || !snapshot.ownerListId) return null;
  const owner = mountedRow($(`#${snapshot.ownerListId}`), snapshot.ownerKey);
  return owner?.querySelector('.working-source-assets') || null;
}

function restoreRowActionFocus(snapshot) {
  if (!snapshot || !snapshot.key || hasModalInteraction()) return null;
  // Never take focus back from a control the person moved to while the action
  // was running; restore only when focus was lost or is still on the button.
  const current = document.activeElement;
  if (current && current !== document.body && current !== snapshot.button && current.isConnected) return null;
  const usable = element => !!element && element.isConnected && !element.disabled &&
    !element.closest?.('.hidden, .filtered-out');
  const list = resolveRowActionFocusList(snapshot);
  const same = mountedRow(list, snapshot.key);
  let target = same
    ? [same.querySelector(`.row-action-${snapshot.kind}`), same.querySelector('.row-icon-button')].find(usable) || null
    : null;
  if (!target) {
    // Reconciliation already emits logical order, including pinned rows.
    for (const [index, row] of Array.from(list?.children || []).entries()) {
      if (row === same || Number(row.dataset.assetIndex ?? index) < snapshot.index) continue;
      const action = row.querySelector(`.row-action-${snapshot.kind}`);
      if (usable(action)) { target = action; break; }
    }
  }
  if (!target) {
    target = [snapshot.headingId, 'asset-review-heading', 'project-file-heading']
      .map(id => id && $(`#${id}`))
      .find(element => element?.isConnected && !element.closest?.('.hidden, .filtered-out')) || null;
    if (target && target.getAttribute?.('tabindex') == null) target.setAttribute('tabindex', '-1');
  }
  target?.focus?.({ preventScroll: true });
  return target;
}

// Send the intended state so retrying a completed action cannot reverse it.
async function submitAssetRowDecision(project, file, kind, button) {
  if (!button || button.disabled) return false;
  const displayName = file && file.name ? file.name : 'Asset';
  const identity = getFileVisualIdentity(file);
  const accountEpoch = accountWorkspaceEpoch;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrent = () => accountWorkspaceEpoch === accountEpoch &&
    projectSelectionEpoch === selectionEpoch && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace !== false;
  const focus = captureRowActionFocus(button, kind);
  button.disabled = true;
  let confirmed = false;
  try {
    await window.crate.removeFile(project.id, identity, kind);
    if (!isCurrent()) return false;
    state.projects = await getAccountCurrentProjects();
    if (!isCurrent()) return false;
    await renderFiles();
    if (!isCurrent()) return false;
    const latest = state.assetWorkspace?.projectId === project.id
      ? (state.assetWorkspace.files || []).find(row => identity && getFileVisualIdentity(row) === identity)
      : null;
    confirmed = !!latest && isPresentedAssetIncluded(latest) === (kind === 'include');
    showToast(confirmed
      ? `${displayName} ${kind === 'include' ? 'included' : 'excluded'}`
      : 'Crate could not confirm that change. Review the asset list.');
  } catch (error) {
    logRendererError(kind === 'include' ? 'asset restoration failed' : 'asset exclusion failed', error);
    if (!isCurrent()) return false;
    showToast(kind === 'include'
      ? 'Crate could not include that asset. Try again.'
      : 'Crate could not exclude that asset. Try again.');
    button.disabled = false;
  }
  // An unchanged row is retained by the keyed list; never leave its control disabled.
  if (button.isConnected) button.disabled = false;
  restoreRowActionFocus(focus);
  return confirmed;
}

function appendAssetFileRemovalAction(row, project, file, { recovery = false } = {}) {
  const displayName = file && file.name ? file.name : 'this asset';
  if (!recovery) {
    const excludeButton = createRowIconButton('exclude', `Exclude ${displayName}`, 'app-file-remove');
    excludeButton.addEventListener('click', event => {
      event.stopPropagation();
      void submitAssetRowDecision(project, file, 'exclude', excludeButton);
    });
    row.appendChild(excludeButton);
    return;
  }
  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.className = 'app-file-recovery';
  removeButton.textContent = 'Remove';
  removeButton.title = `Remove ${displayName} after its first scan failed`;
  removeButton.setAttribute('aria-label', `Remove ${displayName} and recover this project from the failed first scan`);
  removeButton.addEventListener('click', async event => {
    event.stopPropagation();
    removeButton.disabled = true;
    try {
      await window.crate.removeFile(project.id, getFileVisualIdentity(file));
      state.projects = await getAccountCurrentProjects();
      await renderFiles();
    } catch (error) {
      logRendererError('source recovery failed', error);
      showToast('Crate could not remove that failed source. Try again.');
      removeButton.disabled = false;
    }
  });
  row.appendChild(removeButton);
}

function appendAssetFileRestorationAction(row, project, file) {
  const displayName = file && file.name ? file.name : 'this asset';
  const includeButton = createRowIconButton('include', `Include ${displayName}`, 'app-file-remove');
  includeButton.addEventListener('click', event => {
    event.stopPropagation();
    void submitAssetRowDecision(project, file, 'include', includeButton);
  });
  row.appendChild(includeButton);
}

// A file excluded from Needs Review is included through the same accept
// transition as [+] under Needs Review, sharing its reservation and guards.
async function submitExcludedPendingInclusion(projectId, identity, button) {
  const project = state.projects.find(item => item.id === projectId);
  if (!project || !identity) return false;
  if (rendererActionsInFlight.has(`asset-review-batch:${project.id}`)) return undefined;
  if (!getCurrentAssetReviewBatchWorkspace(project)) {
    reconcileCurrentAssetReviewBatchControls();
    return false;
  }
  const records = state.assetWorkspace?.excludedPendingFiles || [];
  const matches = records.filter(file => file?.excludedPending === true && getFileVisualIdentity(file) === identity);
  if (matches.length !== 1) return false;
  const displayName = matches[0].name || 'Asset';
  const accountEpoch = accountWorkspaceEpoch;
  const selectionEpoch = projectSelectionEpoch;
  const isCurrent = () => accountWorkspaceEpoch === accountEpoch &&
    projectSelectionEpoch === selectionEpoch && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace !== false;
  const focus = captureRowActionFocus(button, 'include');
  return runRendererAction(`asset-review-batch:${project.id}`, null, null, async () => {
    restoreAssetReviewBatchControls(project);
    try {
      const result = await window.crate.acceptPending(project.id, identity);
      if (!isCurrent()) return false;
      const projects = await getAccountCurrentProjects();
      if (!isCurrent()) return false;
      state.projects = projects;
      await renderFiles();
      if (!isCurrent()) return false;
      const workspace = state.assetWorkspace?.projectId === project.id ? state.assetWorkspace : null;
      const included = !!result && !!workspace &&
        !(workspace.excludedPendingFiles || []).some(file => getFileVisualIdentity(file) === identity) &&
        (workspace.files || []).some(file => getFileVisualIdentity(file) === identity);
      showToast(included ? `${displayName} included` : `Crate could not include ${displayName}. Try again.`);
      return included;
    } catch (error) {
      if (!isCurrent()) return false;
      logRendererError('excluded asset inclusion failed', error);
      showToast(`Crate could not include ${displayName}. Try again.`);
      return false;
    }
  }, null, () => {
    reconcileCurrentAssetReviewBatchControls();
    if (isCurrent()) restoreRowActionFocus(focus);
  });
}

function appendExcludedPendingInclusionAction(row, project, file) {
  const displayName = file && file.name ? file.name : 'this asset';
  const identity = getFileVisualIdentity(file);
  const button = createRowIconButton('include', `Include ${displayName}`, 'app-file-remove pending-row-action');
  button.disabled = !identity || accountStatus.canUseWorkspace === false ||
    rendererActionsInFlight.has(`asset-review-batch:${project.id}`);
  button.addEventListener('click', event => {
    event.stopPropagation();
    void submitExcludedPendingInclusion(project.id, identity, button);
  });
  row.appendChild(button);
}

function getWorkingSourceRecoveryActions(project, file, lookup = {}) {
  const recovery = file?.selectionRecovery;
  const identity = getFileVisualIdentity(file);
  const workspace = state.assetWorkspace;
  if (!project || state.selectedProjectId !== project.id || workspace?.projectId !== project.id ||
      !assetWorkspaceLoadedRequestId || assetWorkspaceLoadedRequestId !== assetWorkspaceRequestId ||
      !identity || file.protectedSource !== true || file.projectRole !== 'source' ||
      file.sourceSelection !== 'invalid' || file.selectionReason !== 'continuation-identity-changed' ||
      recovery?.version !== 1 || recovery.reason !== 'continuation-identity-changed' ||
      !Number.isSafeInteger(file.selectionRevision) || file.selectionRevision < 0 ||
      file.selectionRevision >= Number.MAX_SAFE_INTEGER || recovery.expectedRevision !== file.selectionRevision ||
      !Array.isArray(recovery.actions) || !recovery.actions.length ||
      recovery.actions.some(action => !['exclude', 'restore'].includes(action)) ||
      new Set(recovery.actions).size !== recovery.actions.length ||
      typeof window.crate?.setWorkingSourceSelection !== 'function') return [];
  lookup.watchRows ??= uniqueIndex([...(workspace.files || []), ...(workspace.pendingFiles || [])], getFileVisualIdentity);
  lookup.files ??= new Set(workspace.files);
  return lookup.watchRows.get(identity) === file && lookup.files.has(file) ? recovery.actions : [];
}

function appendWorkingSourceRecovery(row, copy, project, file, lookup) {
  const actions = getWorkingSourceRecoveryActions(project, file, lookup);
  appendFileStatusBadge(row, 'Needs attention', 'recovery', 'Packaging is blocked until this selection is resolved.');
  const detail = document.createElement('div');
  detail.className = 'working-source-recovery-detail';
  detail.setAttribute('role', 'status');
  detail.setAttribute('tabindex', '-1');
  detail.textContent = actions.length
    ? 'Working-file choice changed. Choose this file’s role.'
    : 'Selection unverified. Refresh the project.';
  if (file.includedAsDependency) detail.textContent += ' Required as an asset.';
  if (actions.length && !actions.includes('restore')) detail.textContent += ' Verify the saved file to include it.';
  copy.appendChild(detail);
  const presentation = { account: accountWorkspaceEpoch, selection: projectSelectionEpoch, tab: tabNavigationEpoch,
    generation: assetWorkspaceRequestGeneration, workspace: assetWorkspaceRequestId, modal: modalLeaseSequence,
    request: packageReviewRequestId, revision: file.selectionRevision, actions: [...actions], row, detail, retired: false, buttons: [] };
  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'working-source-recovery-action';
    button.textContent = action === 'exclude' ? 'Exclude' : 'Include';
    button.setAttribute('aria-label', `${button.textContent} ${file.name || 'working file'} as a working file`);
    button.disabled = !!workingSourceRecoveryOwner;
    presentation.buttons.push(button);
    button.addEventListener('click', event => {
      event.stopPropagation();
      return changeWorkingSourceSelection(project, file, action, presentation, button);
    });
    row.appendChild(button);
  }
}

async function recoverWorkingSourceSelection(project, file, action, presentation, button) {
  const current = () => presentation.account === accountWorkspaceEpoch && presentation.selection === projectSelectionEpoch &&
    presentation.tab === tabNavigationEpoch && presentation.generation === assetWorkspaceRequestGeneration &&
    presentation.workspace === assetWorkspaceRequestId && presentation.modal === modalLeaseSequence &&
    presentation.request === packageReviewRequestId && state.selectedProjectId === project.id &&
    accountStatus.canUseWorkspace && !hasModalInteraction();
  const mounted = ['project-file-list', 'working-assets-list'].some(id => $(`#${id}`)?.contains(presentation.row));
  if (!current() || !mounted || presentation.row.closest?.('.hidden, .filtered-out') || presentation.retired || button?.disabled || !presentation.buttons.includes(button) ||
      !presentation.row.contains(button) || workingSourceRecoveryOwner || continuationChoiceOwner ||
      packageReviewConfirmationInFlight || presentation.revision !== file.selectionRevision ||
      !presentation.actions.includes(action) || !getWorkingSourceRecoveryActions(project, file).includes(action)) return false;
  presentation.retired = true;
  workingSourceRecoveryOwner = presentation;
  // Retire every old package token before crossing the mutation boundary.
  state.packageReviewToken = null;
  presentation.request = ++packageReviewRequestId;
  const confirm = $('#btn-confirm-package');
  if (confirm) confirm.disabled = true;
  presentation.detail.focus({ preventScroll: true });
  for (const control of presentation.buttons) control.disabled = true;
  presentation.detail.textContent = action === 'exclude' ? 'Excluding the working-file role…' : 'Including the working-file role…';
  try {
    let result = null;
    try {
      result = await window.crate.setWorkingSourceSelection(project.id, getFileVisualIdentity(file), {
        action, expectedRevision: presentation.revision,
      });
    } catch (_) { /* Lost replies require refresh, never automatic replay. */ }
    if (!current()) return false;
    presentation.workspace = assetWorkspaceRequestId + 1;
    const refreshed = await renderFiles({ isCurrent: current });
    if (!current()) return false;
    if (!isAuthoritativeWorkspaceRefresh(refreshed, project.id)) {
      showToast('Crate could not refresh the current files. Refresh the project before packaging or choosing again.');
      return false;
    }
    workingSourceRecoveryOwner = null;
    const latest = refreshed.workspace.files.find(row => getFileVisualIdentity(row) === getFileVisualIdentity(file));
    const succeeded = result?.success === true && (!result.projectId || result.projectId === project.id) &&
      latest?.selectionRevision === presentation.revision + 1 &&
      latest.sourceSelection === (action === 'exclude' ? 'excluded' : 'selected');
    await showPackageModal({ runPreScan: false, message: succeeded
      ? 'Selection saved. Review the updated package and any required files.'
      : 'Crate could not confirm that selection change. Review the refreshed files before choosing again.' });
    return succeeded;
  } catch (_) {
    if (current()) showToast('Crate could not refresh the current files. Refresh the project before packaging or choosing again.');
    return false;
  } finally {
    if (workingSourceRecoveryOwner === presentation) {
      workingSourceRecoveryOwner = null;
      // The current workspace owns this reconciliation, even if the retired
      // action belongs to an older account epoch. Never reuse its row or reply.
      const project = state.projects.find(item => item.id === state.selectedProjectId);
      const workspace = state.assetWorkspace;
      if (accountStatus.canUseWorkspace && project && !hasModalInteraction() &&
          assetWorkspaceProjectSnapshot === project && workspace?.projectId === project.id &&
          assetWorkspaceLoadedRequestId && assetWorkspaceLoadedRequestId === assetWorkspaceRequestId &&
          !displayOnlyAssetWorkspaces.has(workspace)) {
        renderAssetWorkspace(project, { trackedFigmaFiles: workspace.trackedFigmaFiles,
          hasActiveCandidates: (workspace.pendingFiles || []).some(file => file.excluded !== true) }, workspace.files);
      }
    }
  }
}

function isWorkingSourcePresentation(file) {
  return ['selected', 'excluded', 'invalid'].includes(file?.sourceSelection);
}

function watchCoverageRowBinding(file) {
  return JSON.stringify([file.visualIdentity, file.visualRevision, file.selectionRevision, file.sourceSelection,
    file.included, file.includedAsDependency, file.effectiveRole, file.requiredBy, file.watchCoverage]);
}

function captureWatchCoveragePresentation(project, workspace) {
  return { project, workspace, status: project.status, account: accountWorkspaceEpoch,
    selection: projectSelectionEpoch, generation: assetWorkspaceRequestGeneration, request: assetWorkspaceRequestId,
    envelope: JSON.stringify(workspace.watchCoverage),
    rows: new WeakMap([...(workspace.files || []), ...(workspace.pendingFiles || [])]
      .filter(row => row && typeof row === 'object').map(row => [row, watchCoverageRowBinding(row)])) };
}

function getWorkingSourceWatchPresentation(project, file, lookup = {}) {
  // Virtual Figma cards and ordinary assets do not use physical-source Watch.
  if (!file || file.virtualFigmaSource === true || !getFileExtension(file) || !(isWorkingSourcePresentation(file) || file.projectRole === 'source')) return null;
  const unknown = { status: 'unknown', label: 'Watch coverage unknown',
    detail: 'Watch coverage unavailable.' };
  const receipt = watchCoveragePresentation, workspace = state.assetWorkspace, envelope = workspace?.watchCoverage;
  const selected = 'project' in lookup ? lookup.project : state.projects.find(item => item.id === state.selectedProjectId);
  if (!project || !receipt || receipt.workspace !== workspace || receipt.project !== project ||
      receipt.status !== project.status || receipt.account !== accountWorkspaceEpoch ||
      receipt.selection !== projectSelectionEpoch || receipt.generation !== assetWorkspaceRequestGeneration ||
      receipt.request !== assetWorkspaceRequestId || assetWorkspaceLoadedRequestId !== receipt.request ||
      state.selectedProjectId !== project.id || workspace?.projectId !== project.id ||
      assetWorkspaceProjectSnapshot !== project || selected !== project ||
      accountStatus.canUseWorkspace !== true || displayOnlyAssetWorkspaces.has(workspace) ||
      !envelope || receipt.envelope !== JSON.stringify(envelope) || envelope.exactPathLimit !== 256 || envelope.nativeDelivery !== 'unverified' ||
      !Number.isSafeInteger(envelope.accountGeneration) || envelope.accountGeneration < 0 ||
      !(envelope.activationToken === null || Number.isSafeInteger(envelope.activationToken) && envelope.activationToken > 0)) return unknown;
  const identity = getFileVisualIdentity(file), revision = getFileVisualRevision(file);
  if (!identity || !revision || file.selectionUnavailable) return unknown;
  // Only share these indexes within a synchronous reconciliation. A later
  // render must recheck identity collisions and live receipt bindings.
  lookup.watchRows ??= uniqueIndex([...(workspace.files || []), ...(workspace.pendingFiles || [])], getFileVisualIdentity);
  lookup.pending ??= new Set(workspace.pendingFiles || []);
  const current = lookup.watchRows.get(identity);
  if (!current) return unknown;
  const pending = lookup.pending.has(current);
  if (receipt.rows.get(current) !== watchCoverageRowBinding(current) ||
      receipt.rows.get(current) !== watchCoverageRowBinding(file) || getFileVisualRevision(current) !== revision || current.selectionRevision !== file.selectionRevision ||
      current.sourceSelection !== file.sourceSelection || current.included !== file.included ||
      current.includedAsDependency !== file.includedAsDependency) return unknown;
  const coverage = current.watchCoverage;
  if (!coverage || coverage.nativeDelivery !== 'unverified') return unknown;
  const reasons = {
    'default-root': ['default-root-eligible'], 'exact-enrolled': ['exact-path-enrolled'],
    'cap-limited': ['exact-path-limit'], inactive: ['watch-inactive', 'watch-unavailable', 'stale-account'],
    'not-included': ['source-not-included'], 'not-admitted': ['source-pending'],
    unsupported: ['format-unsupported', 'source-not-regular', 'source-symlink', 'source-hard-linked'],
    ignored: ['watcher-ignored', 'event-name-ignored'], unavailable: ['source-unavailable', 'enrollment-failed'],
  };
  if (!Object.hasOwn(reasons, coverage.status) || !reasons[coverage.status].includes(coverage.reason)) return unknown;
  if (pending !== (coverage.status === 'not-admitted')) return unknown;
  if (['default-root', 'exact-enrolled', 'cap-limited'].includes(coverage.status) &&
      (project.status !== 'watching' || envelope.activationToken === null || current.included !== true)) return unknown;
  const presentations = {
    'default-root': ['Watch configured · folder', 'Change delivery unverified.'],
    'exact-enrolled': ['Watch configured · file', 'Change delivery unverified.'],
    'cap-limited': ['Not watched · 256-file limit', '256 individual-file Watch limit reached.'],
    inactive: ['Not watched · inactive', coverage.reason === 'watch-inactive'
      ? 'Resume to watch.'
      : 'Watch unavailable.'],
    'not-included': ['Not watched · excluded', 'Excluded.'],
    'not-admitted': ['Not watched · pending', 'Awaiting review.'],
    unsupported: ['Not watched · unsupported', ({ 'format-unsupported': 'Unsupported file type.',
      'source-not-regular': 'Not a regular file.', 'source-symlink': 'Symbolic link.',
      'source-hard-linked': 'Multiple hard links.' })[coverage.reason]],
    ignored: ['Not watched · ignored', coverage.reason === 'event-name-ignored'
      ? 'Ignored filename.' : 'Ignored location.'],
    unavailable: ['Not watched · unavailable', coverage.reason === 'enrollment-failed'
      ? 'Watch enrollment failed.' : 'File unavailable.'],
  };
  const [label, detail] = presentations[coverage.status];
  return { status: coverage.status, label, detail };
}

function appendWorkingSourceWatchCoverage(copy, project, file, lookup) {
  const coverage = getWorkingSourceWatchPresentation(project, file, lookup);
  if (!coverage) return;
  const disclosure = document.createElement('div');
  disclosure.className = 'working-source-watch';
  disclosure.dataset.watchStatus = coverage.status;
  const summary = document.createElement('span');
  summary.className = 'working-source-watch-summary';
  summary.tabIndex = 0;
  summary.textContent = coverage.label;
  summary.setAttribute('aria-label', `${file.name || 'Working file'}: ${coverage.label}`);
  disclosure.appendChild(summary);
  if (['default-root', 'exact-enrolled'].includes(coverage.status)) {
    const delivery = document.createElement('span');
    delivery.textContent = ' · delivery unverified';
    disclosure.appendChild(delivery);
  } else if (['inactive', 'unsupported', 'ignored', 'unavailable'].includes(coverage.status)) {
    const reason = document.createElement('span');
    reason.textContent = ` · ${coverage.detail}`;
    disclosure.appendChild(reason);
  }
  copy.appendChild(disclosure);
}

function isWorkingSourceActionPending(identity) {
  const owner = workingSourceActions.get(identity);
  return !!owner && owner.account === accountWorkspaceEpoch && owner.selection === projectSelectionEpoch && owner.tab === tabNavigationEpoch;
}

function mountedSourceButton(list, identity) {
  const row = mountedRow(list, `visual:${identity}`);
  return row && Array.from(row.children).find(child => child.dataset.sourceIdentity === identity);
}

function focusWorkingSourceControl(identity) {
  const visible = element => element && !element.disabled && !element.closest?.('.hidden') && !element.closest?.('.filtered-out');
  const list = $(state.assetReviewOpen ? '#working-assets-list' : '#project-file-list');
  const virtual = list?.__workingWindow;
  const key = `visual:${identity}`;
  // Excluding or restoring a source can move it to the other end of the
  // sorted list. Materialize that one track before returning keyboard focus.
  if (virtual?.positions.get(key) != null && !mountedRow(list, key)) {
    virtual.requestedIndex = virtual.positions.get(key);
    paintWorkingWindow(list, virtual);
    delete virtual.requestedIndex;
  }
  const action = mountedSourceButton(list, identity);
  if (visible(action)) {
    if (virtual) action.scrollIntoView?.({ block: 'nearest' });
    action.focus?.({ preventScroll: true });
    return;
  }
  const actions = Array.from(document.querySelectorAll('.working-source-action')).filter(visible);
  const target = actions.find(button => button.dataset.sourceIdentity === identity) || actions.find(button => button.dataset.sourceIdentity) ||
    Array.from(document.querySelectorAll('.asset-filter')).find(button => button.getAttribute('aria-pressed') === 'true' && visible(button)) ||
    [$('#asset-review-heading'), $('#project-file-heading')].find(visible);
  if (target && target.tagName !== 'BUTTON') target.setAttribute('tabindex', '-1');
  target?.focus?.({ preventScroll: true });
}

function getWorkingSourceStatus(file) {
  if (file.sourceSelection === 'invalid') return { label: 'Needs attention', detail: 'Selection unverified. Refresh project.' };
  if (file.sourceSelection === 'excluded') {
    if (!file.includedAsDependency) return { label: 'Excluded', detail: '' };
    const sources = Array.isArray(file.requiredBy) ? file.requiredBy.map(sanitizeRendererSourceName).filter(Boolean).join(', ') : '';
    const required = `Excluded working file · Required by ${sources || 'another working file'}.`;
    if (file.verificationRequired && file.verificationStatus === 'pending') return { label: 'Verifying…', detail: `${required} Verifying…` };
    if (file.included !== true) return { label: 'Needs attention', detail: `${required} Unavailable. Open Package Review.` };
    if (file.verificationRequired && !['scanned', 'no-extractor'].includes(file.verificationStatus)) return { label: 'Needs attention', detail: `${required} Verification failed. Check file and links.` };
    return { label: 'Required asset', detail: `Required by ${sources || 'another working file'}.` };
  }
  if (file.verificationRequired && file.verificationStatus === 'pending') return { label: 'Verifying…', detail: 'Verifying links…' };
  if (file.verificationRequired && !['scanned', 'no-extractor'].includes(file.verificationStatus)) return {
    label: 'Needs attention', detail: file.verificationStatus === 'stale'
      ? 'File changed. Open Package Review.'
      : 'Verification failed. Check file and links; open Package Review.'
  };
  return { label: 'Included', detail: file.verificationStatus === 'no-extractor'
    ? 'Automatic link checking unavailable.'
    : '' };
}

function getWorkingSourceActionError(error) {
  if (error === 'working_source_selection_stale' || error === 'working_source_not_excluded') return 'This selection changed. Review the refreshed row before choosing again.';
  if (error === 'working_source_not_found' || error === 'not_found') return 'This working file is no longer available in this project.';
  if (error === 'working_source_identity_unavailable') return 'Crate cannot change this working file’s selection yet.';
  return 'Crate could not confirm this selection change. Refresh the project before choosing again.';
}

async function changeWorkingSourceSelection(project, file, action, presentation = null, button = null) {
  if (file?.sourceSelection === 'invalid') {
    if (!presentation) return false;
    return recoverWorkingSourceSelection(project, file, action, presentation, button);
  }
  const identity = getFileVisualIdentity(file);
  const currentRow = state.assetWorkspace?.projectId === project.id && state.assetWorkspace.files?.find(row => getFileVisualIdentity(row) === identity);
  if (!identity || !currentRow || currentRow.selectionRevision !== file.selectionRevision ||
      currentRow.sourceSelection !== file.sourceSelection || isWorkingSourceActionPending(identity) ||
      !Number.isSafeInteger(file.selectionRevision) || file.selectionRevision < 0 ||
      !['selected', 'excluded'].includes(file.sourceSelection) ||
      action !== (file.sourceSelection === 'excluded' ? 'restore' : 'exclude') ||
      typeof window.crate?.setWorkingSourceSelection !== 'function' ||
      state.selectedProjectId !== project.id || !accountStatus.canUseWorkspace) return false;
  const owner = { account: accountWorkspaceEpoch, selection: projectSelectionEpoch, tab: tabNavigationEpoch };
  const current = () => owner.account === accountWorkspaceEpoch && owner.selection === projectSelectionEpoch &&
    owner.tab === tabNavigationEpoch && state.selectedProjectId === project.id && accountStatus.canUseWorkspace;
  workingSourceActions.set(identity, owner);
  // Retire the old review before awaiting the mutation. Never apply response counts.
  state.packageReviewToken = null;
  packageReviewRequestId += 1;
  const confirm = $('#btn-confirm-package');
  if (confirm) confirm.disabled = true;
  for (const id of ['project-file-list', 'working-assets-list']) {
    const button = mountedSourceButton($(`#${id}`), identity);
    if (button) {
      button.disabled = true;
      button.textContent = action === 'restore' ? 'Verifying…' : 'Excluding…';
      // This direct pending-state mutation must not survive an unchanged-row refresh.
      const row = button.closest?.('[data-render-key]');
      if (row) delete row.dataset.renderSignature;
    }
  }
  let result;
  try {
    result = await window.crate.setWorkingSourceSelection(project.id, identity, { action, expectedRevision: file.selectionRevision });
    if (!current()) return false;
    if (workingSourceActions.get(identity) === owner) workingSourceActions.delete(identity);
    await renderFiles({ isCurrent: current });
    if (!current()) return false;
    const latest = state.assetWorkspace?.projectId === project.id && state.assetWorkspace.files?.find(row => getFileVisualIdentity(row) === identity);
    if (!result?.success) showToast(getWorkingSourceActionError(result?.error));
    else if (latest) showToast(getWorkingSourceStatus(latest).detail);
    focusWorkingSourceControl(identity);
    return result?.success === true;
  } catch (_) {
    if (current()) showToast(getWorkingSourceActionError(null));
    return false;
  } finally {
    if (workingSourceActions.get(identity) === owner) workingSourceActions.delete(identity);
    if (current() && !result) {
      try {
        await renderFiles({ isCurrent: current });
        if (current() && !isWorkingSourceActionPending(identity)) focusWorkingSourceControl(identity);
      } catch (_) {}
    }
  }
}

function appendWorkingSourceControls(row, copy, project, file, lookup) {
  if (file.sourceSelection === 'invalid') return appendWorkingSourceRecovery(row, copy, project, file, lookup);
  const choice = getWorkingFileChoiceForSource(project, file, lookup);
  if (choice) {
    appendFileStatusBadge(row, choice.ready ? 'New' : 'Needs verification', 'choice', 'Choose whether to replace a working file or keep it.');
    if (choice.ready) return;
  }
  const status = getWorkingSourceStatus(file);
  if (!choice) appendFileStatusBadge(row, status.label, file.sourceSelection === 'excluded' ? 'excluded' : 'protected', status.detail);
  const detail = document.createElement('div');
  detail.className = 'working-source-detail';
  detail.textContent = status.detail;
  if (!choice && status.detail) copy.appendChild(detail);
  const identity = getFileVisualIdentity(file);
  if (!identity || !Number.isSafeInteger(file.selectionRevision) || file.selectionRevision < 0 ||
      !['selected', 'excluded'].includes(file.sourceSelection) ||
      typeof window.crate?.setWorkingSourceSelection !== 'function') return;
  const action = file.sourceSelection === 'excluded' ? 'restore' : 'exclude';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'working-source-action';
  button.dataset.sourceIdentity = identity;
  button.disabled = isWorkingSourceActionPending(identity);
  button.textContent = button.disabled ? (action === 'restore' ? 'Verifying…' : 'Updating…') : action === 'restore' ? 'Include' : 'Exclude';
  button.setAttribute('aria-label', `${action === 'restore' ? 'Include' : 'Exclude'} ${file.name || 'working file'}`);
  button.addEventListener('click', event => { event.stopPropagation(); void changeWorkingSourceSelection(project, file, action); });
  row.appendChild(button);
}

function isPresentedAssetIncluded(file) {
  return typeof file?.included === 'boolean' ? file.included : file?.excluded !== true;
}

function createAssetFileRow(
  project,
  file,
  {
    excluded = false,
    protectedSource = false,
    sourceRecoveryAllowed = false,
    previewPriority = 0,
    loadVisual = true,
    selectable = false,
    showAssetOrigin = false,
    lookup,
    figmaContext,
  } = {}
) {
  // Ordinary assets use effective membership: a required dependency can
  // override saved exclusion intent. Working-source intent stays separate.
  if (!isWorkingSourcePresentation(file) && typeof file?.included === 'boolean') excluded = !isPresentedAssetIncluded(file);
  if (file?.sourceSelection === 'excluded') excluded = true;
  const row = document.createElement('div');
  row.className = `app-file asset-file-row${excluded ? ' is-excluded' : ''}${protectedSource ? ' is-protected' : ''}${sourceRecoveryAllowed ? ' is-recoverable' : ''}`;
  row.setAttribute('role', 'listitem');
  const workingChoice = getWorkingFileChoiceForSource(project, file, lookup);
  if (isWorkingSourcePresentation(file)) {
    row.dataset.workingSourceIdentity = getFileVisualIdentity(file) || '';
    row.tabIndex = -1;
    row.classList.toggle('is-selected-source', !workingChoice && file.sourceSelection === 'selected' && getWorkingSourceStatus(file).label === 'Included');
    row.classList.toggle('has-working-choice', !!workingChoice);
  }
  row.dataset.assetCategory = excluded
    ? 'excluded'
    : (file?.assetOrigin === 'existing' ? 'existing' : 'added');
  row.dataset.assetSearch = getAssetReviewSearchText(file);
  if (selectable) {
    const selected = state.assetReviewSelectedKey === getRendererItemKey(file);
    row.tabIndex = 0;
    row.setAttribute('aria-selected', String(selected));
    row.classList.toggle('is-selected', selected);
    const select = () => {
      state.assetReviewSelectedKey = row.dataset.renderKey || getRendererItemKey(file);
      const list = row.parentElement;
      if (list?.__assetReviewVirtualState) {
        renderVirtualAssetList(list, list.__assetReviewVirtualState.items, list.__assetReviewVirtualState.build);
      }
    };
    row.addEventListener('click', event => {
      if (event.target?.closest?.('button')) return;
      select();
    });
    row.addEventListener('keydown', event => {
      if (event.target?.closest?.('button')) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      select();
    });
  }
  row.appendChild(createFileVisual(project && project.id, file, {
    priority: previewPriority,
    loadVisual,
  }));

  const copy = document.createElement('div');
  copy.className = 'asset-file-copy';
  const name = document.createElement('div');
  name.className = 'app-file-name';
  name.textContent = file && file.name ? file.name : 'Untitled file';
  name.title = name.textContent;
  copy.appendChild(name);
  let origin = appendAppOriginLabel(copy, file, project, { includeSource: !protectedSource, figmaContext });
  if (showAssetOrigin && ['existing', 'added'].includes(file.assetOrigin)) {
    if (!origin) {
      origin = document.createElement('div');
      origin.className = 'file-origin';
      copy.appendChild(origin);
    }
    const category = document.createElement('span');
    category.className = 'nested-asset-origin';
    category.textContent = file.assetOrigin === 'existing' ? 'Existing' : 'Added';
    origin.insertBefore(category, origin.children[0] || null);
  }
  if (file && file.virtualFigmaSource === true && project && project.id) {
    // Live Figma scan progress for this project's Figma row, kept current
    // in place by updateFigmaScanProgressRows.
    const progressLine = document.createElement('div');
    progressLine.className = 'figma-scan-progress';
    progressLine.setAttribute('data-project-id', project.id);
    progressLine.textContent = getFigmaScanProgressText(state.figmaScanProgress[project.id]);
    copy.appendChild(progressLine);
  }
  row.appendChild(copy);

  let hasStatusBadge = false;
  if (file && file.figmaAssetUnavailable === true && !excluded) {
    appendFileStatusBadge(row, 'Unavailable', 'recovery', 'No longer available in Figma — Exclude this asset to package');
    hasStatusBadge = true;
  } else if (file && file.embedded) {
    appendFileStatusBadge(row, 'EMB', 'embedded', 'Embedded - extracted at package time');
    hasStatusBadge = true;
  } else if (file && file.linked === true) {
    appendFileStatusBadge(row, 'LNK', 'linked', 'Linked file - confirmed path');
    hasStatusBadge = true;
  }
  if (isWorkingSourcePresentation(file)) {
    appendWorkingSourceControls(row, copy, project, file, lookup);
  } else if (protectedSource && sourceRecoveryAllowed) {
    appendFileStatusBadge(row, 'Scan failed', 'recovery', 'Remove this source to recover the project, then add a valid project file');
    appendAssetFileRemovalAction(row, project, file, { recovery: true });
  } else if (protectedSource && file.virtualFigmaSource === true && FIGMA_SCAN_STATUS_BADGES[file.figmaScanStatus]) {
    // A Figma source is "Ready" only when the last scan read it completely.
    const badge = getFigmaSourceStatusBadge(file, project);
    if (isFigmaSourceBadgeActionable(file, project)) {
      appendFigmaSourceStatusTrigger(row, project, file, badge);
    } else {
      appendFileStatusBadge(row, badge.label, badge.className, badge.title);
    }
  } else if (protectedSource) {
    appendFileStatusBadge(row, file.selectionUnavailable ? 'Unavailable' : 'Ready', 'protected', file.selectionUnavailable ? 'Refresh the project to check this working file’s selection.' : 'Working files are always included');
  } else if (file.includedAsDependency) {
    // Existing/Added lists use fixed virtual rows. Keep the full explanation
    // in an accessible disclosure action rather than adding a wrapping line.
    const explanation = `Required by ${(file.requiredBy || []).map(sanitizeRendererSourceName).filter(Boolean).join(', ') || 'an included working file'}.` +
      (file.included === false ? ' Required asset unavailable.' : '');
    const required = document.createElement('button');
    required.type = 'button';
    row.classList.add('has-required-dependency');
    required.className = 'working-source-action required-dependency-action';
    required.textContent = file.included === false ? 'Unavailable' : 'Required asset';
    required.title = explanation;
    required.setAttribute('aria-label', `Why ${file.name || 'this asset'} is required: ${explanation}`);
    required.addEventListener('click', event => { event.stopPropagation(); showToast(explanation); });
    row.appendChild(required);
  } else if (file?.excludedPending === true) {
    appendFileStatusBadge(row, 'Excluded', 'excluded', 'Excluded from this package');
    appendExcludedPendingInclusionAction(row, project, file);
  } else if (excluded) {
    appendFileStatusBadge(row, 'Excluded', 'excluded', 'Excluded from this package');
    appendAssetFileRestorationAction(row, project, file);
  } else {
    if (!hasStatusBadge) appendFileStatusBadge(row, 'Included', 'included', 'Included in this package');
    appendAssetFileRemovalAction(row, project, file);
  }
  if (workingChoice) row.appendChild(createWorkingFileChoiceCard(project, workingChoice));
  appendWorkingSourceWatchCoverage(protectedSource ? row : copy, project, file, lookup);
  return row;
}

function setAssetPanelCount(element, includedCount, totalCount = includedCount) {
  if (!element) return;
  element.textContent = includedCount === totalCount
    ? `${includedCount}`
    : `${includedCount} of ${totalCount}`;
}

function renderAssetPanelList(list, project, files, options = {}) {
  if (!list) return;
  setAssetReviewProject(project.id);
  const allFiles = Array.isArray(files) ? files : [];
  allFiles.forEach(getRendererItemKey);
  const figmaContext = options.figmaContext ?? projectHasFigmaContext(project);
  const buildRow = (file, index, lookup) => createAssetFileRow(project, file, {
    lookup, figmaContext,
    excluded: file.excluded === true,
    protectedSource: file.protectedSource === true || options.protectedSource === true,
    sourceRecoveryAllowed: file.sourceRecoveryAllowed === true,
    previewPriority: options.previewPriority || 0,
    loadVisual: options.loadVisual !== false,
    selectable: options.selectable === true,
    showAssetOrigin: options.showAssetOrigin === true,
  });
  if (!Array.isArray(files) || files.length === 0) {
    const emptyMessage = options.emptyMessage || 'No assets in this group.';
    resetVirtualAssetList(list);
    reconcileKeyedList(list, [{ empty: true, message: emptyMessage }], item => {
      const empty = document.createElement('div');
      empty.className = 'asset-panel-empty';
      empty.textContent = item.message;
      return empty;
    }, item => `empty:${item.message}`);
    return;
  }
  // Only Review Assets panels opt into fixed virtual rows. Working Files keeps
  // its normal grid flow, spacing, and scroll position on same-project refreshes.
  if (options.virtualized !== true && list.__assetReviewVirtualState) {
    resetVirtualAssetList(list);
    reconcileKeyedList(list, [], () => null);
  }
  list.__assetReviewAllItems = allFiles;
  if (options.virtualized === true) {
    if (options.deferRender === true) ensureVirtualAssetState(list, buildRow);
    else renderVirtualAssetList(list, allFiles, buildRow);
  } else if (allFiles.length > ASSET_WINDOW_THRESHOLD && options.protectedSource) {
    // Hierarchy filtering determines which sources need a track, including
    // sources that only match through a dependency.
    list.__workingBuild = buildRow;
    if (!options.deferRender) renderWorkingWindow(list, allFiles, buildRow, () => {});
  } else {
    delete list.__workingBuild;
    resetWorkingWindow(list);
    reconcileKeyedList(list, allFiles, buildRow);
  }
}

function createRecentAssetCard(project, file, { previewPriority = 0, loadVisual = true, figmaContext } = {}) {
  const card = document.createElement('div');
  card.className = 'recent-asset-card';
  card.setAttribute('role', 'listitem');
  card.appendChild(createFileVisual(project.id, file, { priority: previewPriority, loadVisual }));
  const name = document.createElement('span');
  name.textContent = file?.name || 'Untitled asset';
  name.title = name.textContent;
  card.appendChild(name);
  appendAppOriginLabel(card, file, project, { figmaContext });
  return card;
}

function appendDefinitionRow(list, label, value, className = '') {
  if (!list) return;
  const row = document.createElement('div');
  row.className = `asset-origin-row${className ? ` ${className}` : ''}`;
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  description.textContent = String(value);
  row.appendChild(term);
  row.appendChild(description);
  list.appendChild(row);
}

function setCountText(id, value) {
  const element = $(`#${id}`);
  if (element) element.textContent = String(value);
}

// Nest only an unambiguous dependency under a currently presented source.
// Names, extensions, and observation order never establish a relationship.
function indexAssetParents(sources) {
  return {
    included: uniqueIndex(sources.filter(source => source.included === true), getFileVisualIdentity),
    figma: uniqueIndex(sources.filter(source => source.virtualFigmaSource), getFileVisualIdentity),
  };
}

function getAssetReviewParent(file, sources) {
  if (!isPresentedAssetIncluded(file)) return null;
  const relationships = Array.isArray(file.currentWorkingSources) ? file.currentWorkingSources.map(source => source.identity) : file.requiredSourceIdentities;
  const identities = Array.isArray(relationships) ? [...new Set(relationships)] : [];
  const parents = Array.isArray(sources) ? indexAssetParents(sources) : sources;
  if (identities.length === 1) return parents.included.get(identities[0]) || null;
  if (!identities.length && file.figmaSourceIdentity) return parents.figma.get(`figma-source:${file.figmaSourceIdentity}`) || null;
  return null;
}

function renderAssetReviewHierarchy(filterItems, matchesItem = null) {
  const logical = state.assetReviewLogicalItems;
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  if (!logical || !project) return;
  const itemMatches = typeof matchesItem === 'function'
    ? matchesItem
    : (file, category) => filterItems([file], category).length > 0;
  const sources = logical.working || [];
  const figmaContext = projectHasFigmaContext(project);
  const parents = indexAssetParents(sources);
  const groups = new Map(sources.map(source => [source, []]));
  const standalone = { existing: [], added: [] };
  for (const category of ['existing', 'added']) {
    for (const file of logical[category] || []) {
      const parent = getAssetReviewParent(file, parents);
      if (parent) groups.get(parent).push({ file, category });
      else standalone[category].push(file);
    }
  }
  let visibleSources = 0;
  for (const listId of ['working-assets-list', 'project-file-list']) {
    const reviewing = listId === 'working-assets-list';
    const workingList = $(`#${listId}`);
    if (!workingList) continue;
    const visibleGroups = new Map();
    const shown = sources.filter(source => {
      const entries = groups.get(source);
      const visible = reviewing ? entries.filter(entry => itemMatches(entry.file, entry.category)) : entries;
      visibleGroups.set(source, visible);
      return !reviewing || visible.length > 0 || itemMatches(source, 'working');
    });
    if (reviewing) visibleSources = shown.length;
    const decorated = new WeakSet();
    const decorate = (row, source) => {
      if (decorated.has(row)) return;
      decorated.add(row);
      const entries = groups.get(source);
      const visible = visibleGroups.get(source);
      let children = row.querySelector('.working-source-assets');
      if (entries.length && !children) {
        children = document.createElement('div');
        children.className = 'working-source-assets asset-card-grid';
        children.setAttribute('role', 'list');
        children.setAttribute('aria-label', `Assets used by ${source.name || 'working file'}`);
        const watch = row.querySelector('.working-source-watch');
        if (watch) row.insertBefore(children, watch);
        else row.appendChild(children);
      }
      if (children) {
        renderAssetPanelList(children, project, visible.map(entry => entry.file), {
          virtualized: true, loadVisual: false, selectable: true, showAssetOrigin: true, figmaContext,
        });
        children.classList.toggle('hidden', visible.length === 0);
      }
      row.classList.remove('filtered-out');
    };
    if (workingList.__workingBuild) {
      renderWorkingWindow(workingList, shown, workingList.__workingBuild, decorate);
    } else {
      const visible = new Set(shown);
      sources.forEach((source, index) => {
        const row = workingList.children[index];
        if (!row || row.dataset.renderKey !== getRendererItemKey(source)) return;
        decorate(row, source);
        row.classList.toggle('filtered-out', !visible.has(source));
      });
    }
  }
  $('#working-assets-section')?.classList.toggle('filtered-out', visibleSources === 0);
  let visibleStandalone = 0;
  for (const category of ['existing', 'added']) {
    const list = $(`#${category}-assets-list`);
    const visible = filterItems(standalone[category], category);
    if (list?.__assetReviewVirtualState) setVirtualAssetItems(list, visible, list.__assetReviewVirtualState.build);
    const section = $(`#${category}-assets-section`);
    visibleStandalone += visible.length;
    section?.classList.toggle('hidden', visible.length === 0);
    setAssetPanelCount($(`#${category}-assets-count`), visible.filter(isPresentedAssetIncluded).length, visible.length);
  }
  return visibleSources + visibleStandalone;
}

function applyAssetReviewFilter() {
  const filter = state.assetReviewFilter || 'all';
  const query = String(state.assetReviewQuery || '').trim().toLowerCase();
  const logicalItems = state.assetReviewLogicalItems || {};
  const filterKey = JSON.stringify([filter, query]);
  if (state.lastAssetFilter !== filterKey) {
    state.lastAssetFilter = filterKey;
    for (const id of ['existing-assets-list', 'added-assets-list', 'pending-file-list']) {
      const list = $(`#${id}`);
      if (list) list.scrollTop = 0;
    }
    const page = $('.app-content');
    if ($('#working-assets-list')?.__workingWindow && page) page.scrollTop = 0;
  }
  const matchesAssetItem = (file, category) => {
    const excluded = category === 'missing' ? file.excluded === true : isWorkingSourcePresentation(file)
      ? file.sourceSelection === 'excluded'
      : !isPresentedAssetIncluded(file);
    const matchesFilter = filter === 'all'
      || (filter === 'excluded' && excluded)
      || (filter === category && !excluded);
    return matchesFilter && (!query || getAssetReviewSearchText(file).includes(query));
  };
  const filterItems = (items, category) => (Array.isArray(items) ? items : []).filter(file => matchesAssetItem(file, category));
  // When a selected project exists, renderAssetReviewHierarchy owns the virtualized
  // standalone #existing-assets-list and #added-assets-list updates right below.
  const hierarchyOwnsStandaloneLists = Boolean(
    state.assetReviewLogicalItems && state.projects.find(item => item.id === state.selectedProjectId)
  );
  const listDefinitions = [
    { listId: 'working-assets-list', category: 'working', items: logicalItems.working },
    { listId: 'existing-assets-list', category: 'existing', items: logicalItems.existing },
    { listId: 'added-assets-list', category: 'added', items: logicalItems.added },
  ];
  for (const { listId, category, items } of listDefinitions) {
    const list = $(`#${listId}`);
    if (!list || (category === 'working' && hierarchyOwnsStandaloneLists)) continue;
    const virtual = list.__assetReviewVirtualState;
    const filtered = virtual && hierarchyOwnsStandaloneLists ? null : filterItems(items, category);
    if (virtual) {
      if (filtered) setVirtualAssetItems(list, filtered, virtual.build);
    } else {
      const visibleKeys = new Set(filtered.map(getRendererItemKey));
      for (const row of list.children || []) {
        if (category === 'working') {
          row.classList.toggle('filtered-out', !visibleKeys.has(row.dataset?.renderKey));
        } else if (!Array.isArray(list.__assetReviewAllItems)) {
          const rowCategory = row.dataset?.assetCategory || category;
          const matchesFilter = filter === 'all' || filter === rowCategory || (filter === 'excluded' && rowCategory === 'excluded');
          const matchesQuery = !query || String(row.dataset?.assetSearch || '').includes(query);
          row.classList.toggle('filtered-out', !matchesFilter || !matchesQuery);
        }
      }
    }
    const section = list.parentElement || null;
    if (section && typeof section.classList?.toggle === 'function') {
      // Only Excluded needs a match before the hierarchy filters its virtual lists.
      const hasMatches = () => filtered
        ? filtered.length > 0
        : Array.isArray(items) && items.some(file => matchesAssetItem(file, category));
      const isWorking = category === 'working';
      section.classList.toggle('filtered-out', isWorking
        ? !['all', 'excluded'].includes(filter) || !hasMatches()
        : filter === 'missing' || filter === 'existing' && category !== 'existing' || filter === 'added' && category !== 'added' || filter === 'excluded' && !hasMatches());
    }
  }
  const filterShowsPending = filter === 'all' || filter === 'missing';
  const filteredPending = filterItems(logicalItems.missing, 'missing');
  const pending = $('#pending-section');
  const pendingList = $('#pending-file-list');
  if (pending && pendingList) {
    if (pendingList.__assetReviewVirtualState) {
      setVirtualAssetItems(pendingList, filteredPending, pendingList.__assetReviewVirtualState.build);
      pending.classList.toggle('filtered-out', !filterShowsPending || filteredPending.length === 0);
    } else {
      let visiblePendingCount = 0;
      for (const row of pendingList.children || []) {
        const matchesQuery = !query || String(row.dataset?.assetSearch || '').includes(query);
        const visible = filterShowsPending && matchesQuery;
        row.classList.toggle('filtered-out', !visible);
        if (visible) visiblePendingCount += 1;
      }
      pending.classList.toggle('filtered-out', !filterShowsPending || visiblePendingCount === 0);
    }
  }
  // The alert describes the Needs Save rows that the search leaves visible.
  // Filters other than All and Needs Review hide it with its section, without
  // changing its text, so switching filters is not announced. Wait for the
  // selected project's current workspace after an account change.
  const workspaceCurrent = !!state.selectedProjectId && state.assetWorkspace?.projectId === state.selectedProjectId;
  let alertItems = [];
  if (workspaceCurrent) {
    const candidates = filterShowsPending ? filteredPending : logicalItems.missing;
    alertItems = (Array.isArray(candidates) ? candidates : []).filter(file => (
      file.excluded !== true && (filterShowsPending || !query || getAssetReviewSearchText(file).includes(query))
    ));
  }
  renderNeedsSaveAlert(alertItems);
  const visibleHierarchyCount = renderAssetReviewHierarchy(filterItems, matchesAssetItem);
  const emptyAdded = (logicalItems.added || []).length === 0;
  const excludedCount = [...(logicalItems.working || []), ...(logicalItems.existing || []), ...(logicalItems.added || [])]
    .filter(file => isWorkingSourcePresentation(file) ? file.sourceSelection === 'excluded' : !isPresentedAssetIncluded(file)).length;
  if (visibleHierarchyCount === undefined) $('#added-assets-section')?.classList.toggle('hidden', emptyAdded);
  const emptyResult = $('#asset-review-empty');
  if (emptyResult) {
    const noMatches = visibleHierarchyCount === 0 && filteredPending.length === 0;
    emptyResult.classList.toggle('hidden', !noMatches || (filter === 'all' && !query));
    emptyResult.textContent = query ? 'No files match your search.' : ({ added: 'No added assets.', existing: 'No existing assets.', excluded: 'No excluded files.', missing: 'No files need review.' })[filter] || '';
  }
  $('#added-empty-tile')?.classList.toggle('hidden', !emptyAdded);
  $('#excluded-empty-tile')?.classList.toggle('hidden', excludedCount !== 0);
  $('#review-empty-states')?.classList.toggle('hidden', filter !== 'all' || !!query || (!emptyAdded && excludedCount !== 0));
  $$('.asset-filter').forEach(button => {
    const active = button.dataset.assetFilter === filter;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function renderAssetDashboard(project, sourceFiles, existingAssets, addedAssets, pendingFiles, figmaSourceCount = 0) {
  const includedExisting = existingAssets.filter(isPresentedAssetIncluded);
  const excluded = [...existingAssets, ...addedAssets].filter(file => !isPresentedAssetIncluded(file));
  const includedAdded = addedAssets.filter(isPresentedAssetIncluded);
  setCountText('metric-existing-count', includedExisting.length);
  setCountText('metric-added-count', includedAdded.length);
  setCountText('metric-missing-count', pendingFiles.length);
  const workspace = state.assetWorkspace?.projectId === project.id ? state.assetWorkspace : null;
  const counts = workspace?.semanticCounts;
  const workingSummary = $('#working-source-summary');
  if (workingSummary) {
    workingSummary.classList.add('hidden');
    workingSummary.textContent = counts ? `${counts.selectedWorkingSources} included local working file(s) · ${counts.excludedWorkingSources} excluded local working file(s)` +
      `${figmaSourceCount ? ` · ${figmaSourceCount} tracked Figma working file(s)` : ''} · ${counts.includedAssets} included asset(s)` : '';
  }
  // Remembered Needs Review exclusions are not project files, so membership
  // counts never include them; they count in the Excluded tab only.
  const excludedPendingCount = addedAssets.filter(file => file?.excludedPending === true).length;
  const excludedCount = counts
    ? counts.excludedWorkingSources + counts.excludedAssets + excludedPendingCount
    : excluded.length;
  setCountText('metric-excluded-count', excludedCount);
  setCountText('filter-count-all', existingAssets.length + addedAssets.length + pendingFiles.length);
  setCountText('filter-count-existing', includedExisting.length);
  setCountText('filter-count-added', includedAdded.length);
  setCountText('filter-count-missing', pendingFiles.length);
  setCountText('filter-count-excluded', excludedCount);

  const alert = $('#project-linking-alert');
  const blocked = workspace?.workingSourceSelectionBlocked === true;
  if (alert) {
    const first = pendingFiles[0];
    alert.textContent = first ? `${first.name || 'Untitled file'}${pendingFiles.length > 1 ? ` + ${pendingFiles.length - 1} more` : ''}` : 'Review project assets';
    const detail = $('#project-review-detail');
    const eyebrow = $('#project-review-eyebrow');
    // When every row needs a save, say so and give the same sentence as the
    // Review Assets alert. Mixed lists keep the general review wording.
    const needsSave = getNeedsSaveFiles(pendingFiles);
    const allNeedSave = pendingFiles.length > 0 && needsSave.length === pendingFiles.length;
    if (eyebrow) eyebrow.textContent = allNeedSave
      ? `${pendingFiles.length} asset${pendingFiles.length === 1 ? ' needs' : 's need'} save`
      : pendingFiles.length
        ? `${pendingFiles.length} file${pendingFiles.length === 1 ? ' needs' : 's need'} review`
        : blocked ? 'Package needs review' : 'Project assets';
    if (detail) detail.textContent = allNeedSave
      ? getNeedsSaveSentence(needsSave, { pronoun: true })
      : first
        ? `${getPendingCaptureState(first) === 'observed' ? 'Opened · Pending' : getPendingFileReason(first).replace(/\.$/, '')} · Not in the package`
        : '';
    alert.classList.remove('hidden');
    $('.project-review-entry')?.classList.toggle('is-clear', !pendingFiles.length && !blocked);
  }
  const packageWarning = $('#project-package-warning');
  if (packageWarning) {
    const facts = [];
    if (counts?.unresolvedVerification) facts.push(`${counts.unresolvedVerification} working file${counts.unresolvedVerification === 1 ? ' needs' : 's need'} verification`);
    if (counts?.missingRequiredReferences) facts.push(`${counts.missingRequiredReferences} required link${counts.missingRequiredReferences === 1 ? '' : 's'} unavailable`);
    if (counts?.relationshipHolds) facts.push(`${counts.relationshipHolds} unresolved file relationship${counts.relationshipHolds === 1 ? '' : 's'}`);
    packageWarning.textContent = blocked ? `Package blocked${facts.length ? `: ${facts.join(' · ')}` : ': verification needs attention'}. Review working files and required assets.` : '';
    packageWarning.classList.toggle('hidden', !blocked);
  }

  const figmaContext = projectHasFigmaContext(project);
  const recentList = $('#recent-assets-list');
  if (recentList) {
    const recent = [...includedExisting, ...includedAdded].slice(-5).reverse();
    reconcileKeyedList(recentList, recent, file => createRecentAssetCard(project, file, {
      figmaContext,
      previewPriority: state.assetReviewOpen ? 10 : 0,
      loadVisual: state.assetReviewOpen !== true,
    }));
    const remaining = Math.max(0, includedExisting.length + includedAdded.length - recent.length);
    const moreKey = 'recent-more';
    if (remaining > 0) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'recent-assets-more';
      more.dataset.renderKey = moreKey;
      more.dataset.renderSignature = String(remaining);
      more.textContent = `+${remaining}`;
      more.setAttribute('aria-label', `Review ${remaining} more assets`);
      more.addEventListener('click', openAssetReviewWorkspace);
      recentList.appendChild(more);
    }
  }

  const originList = $('#asset-origin-list');
  if (originList) {
    originList.innerHTML = '';
    const originCounts = new Map();
    for (const file of [...includedExisting, ...includedAdded]) {
      const label = getFileAppPresentation(file, project, figmaContext).label;
      if (label) originCounts.set(label, (originCounts.get(label) || 0) + 1);
    }
    for (const [label, count] of [...originCounts.entries()].sort((a, b) => b[1] - a[1])) {
      appendDefinitionRow(originList, label, count);
    }
    if (pendingFiles.length) appendDefinitionRow(originList, 'Needs Review', pendingFiles.length, 'warning');
  }

  const summary = (counts ? `${counts.includedAssets} asset${counts.includedAssets === 1 ? '' : 's'} included` +
    ` · ${counts.selectedWorkingSources} ${figmaSourceCount ? 'local ' : ''}Working File${counts.selectedWorkingSources === 1 ? '' : 's'} included` +
    `${figmaSourceCount ? ` · ${figmaSourceCount} Figma Working File${figmaSourceCount === 1 ? '' : 's'} tracked` : ''}` +
    `${workspace?.workingSourceSelectionBlocked ? ' · Verification needs attention' : ''}` : 'Package selection and verification unavailable') +
    `${pendingFiles.length ? ` · ${pendingFiles.length} needs review` : ''}`;
  const reviewFooter = $('#asset-review-footer-summary');
  if (reviewFooter) reviewFooter.textContent = summary;
}

function openAssetReviewWorkspace() {
  state.assetReviewOpen = true;
  $('#project-dashboard')?.classList.add('hidden');
  $('#asset-review-workspace')?.classList.remove('hidden');
  $('#asset-review-heading')?.focus?.();
  applyAssetReviewFilter();
}

function closeAssetReviewWorkspace() {
  state.assetReviewOpen = false;
  $('#asset-review-workspace')?.classList.add('hidden');
  $('#project-dashboard')?.classList.remove('hidden');
  $('#btn-review-assets')?.focus?.();
}

function renderAssetWorkspace(project, options = {}, presentedFiles = null) {
  if (!project) return;
  setAssetReviewProject(project.id);
  const files = Array.isArray(presentedFiles) ? presentedFiles : (Array.isArray(project.files) ? project.files : []);
  const figmaContext = projectHasFigmaContext(project);
  const physicalSourceFiles = files.filter(file => file && (file.protectedSource === true || file.projectRole === 'source'));
  const figmaSourceIdentities = new Set();
  const keylessFigmaSourceNames = [];
  let keylessFigmaSourceNameCursor = 0;
  const figmaSourceFiles = [];
  const trackedFigmaFiles = Array.isArray(options.trackedFigmaFiles) ? options.trackedFigmaFiles : null;
  const figmaScanStatusByIdentity = new Map();
  const figmaScanNoteByIdentity = new Map();
  for (const trackedFile of trackedFigmaFiles || []) {
    const identity = typeof trackedFile?.figmaSourceIdentity === 'string' ? trackedFile.figmaSourceIdentity.trim() : '';
    const status = Object.prototype.hasOwnProperty.call(FIGMA_SCAN_STATUS_BADGES, trackedFile?.figmaScanStatus)
      ? trackedFile.figmaScanStatus
      : null;
    if (identity && status && !figmaScanStatusByIdentity.has(identity)) {
      figmaScanStatusByIdentity.set(identity, status);
      if (trackedFile.figmaScanNote === 'version-not-checked') figmaScanNoteByIdentity.set(identity, 'version-not-checked');
    }
  }
  for (const file of files) {
    if (file?.appFamily !== 'figma' || typeof file.sourceName !== 'string' || !file.sourceName.trim()) continue;
    const sourceName = file.sourceName.trim();
    const identity = typeof file.figmaSourceIdentity === 'string' && file.figmaSourceIdentity.trim()
      ? file.figmaSourceIdentity.trim()
      : null;
    // A display name is not an identity.  Keyless records remain visible
    // independently so same-name Figma files cannot hide one another.
    if (!identity && Array.isArray(project.figmaTrackedFiles) && project.figmaTrackedFiles.length > 0) {
      keylessFigmaSourceNames.push(sourceName);
      continue;
    }
    if (identity && figmaSourceIdentities.has(identity)) continue;
    if (identity) figmaSourceIdentities.add(identity);
    figmaSourceFiles.push({
      name: sourceName,
      ext: '',
      appFamily: 'figma',
      virtualFigmaSource: true,
      sourceName: null,
      assetOrigin: 'added',
      projectRole: 'source',
      protectedSource: true,
      sourceRecoveryAllowed: false,
      excluded: false,
      figmaScanStatus: identity ? figmaScanStatusByIdentity.get(identity) || null : null,
      ...(identity && figmaScanNoteByIdentity.has(identity) ? { figmaScanNote: 'version-not-checked' } : {}),
      visualIdentity: identity ? `figma-source:${identity}` : null,
      visualRevision: identity
        ? `figma-source:${identity}:${figmaScanStatusByIdentity.get(identity) || 'none'}${figmaScanNoteByIdentity.has(identity) ? ':version-not-checked' : ''}`
        : null,
    });
  }
  // Merge the authoritative safe tracked-file projection with materialized
  // rows per source.  Its identity is opaque when present; keyless records
  // remain separate objects and never use a display name as a key.
  const authoritativeTrackedFiles = trackedFigmaFiles || (
    figmaSourceFiles.length === 0 && Array.isArray(project.figmaTrackedFiles)
      ? project.figmaTrackedFiles.map(trackedFile => ({
        displayName: trackedFile?.displayName || trackedFile?.name || null,
        figmaSourceIdentity: null,
      }))
      : []
  );
  for (const trackedFile of authoritativeTrackedFiles) {
      const identity = typeof trackedFile?.figmaSourceIdentity === 'string' && trackedFile.figmaSourceIdentity.trim()
        ? trackedFile.figmaSourceIdentity.trim()
        : null;
      const trackedDisplayName = trackedFile?.displayName || trackedFile?.name || null;
      const sourceName = trackedDisplayName || keylessFigmaSourceNames[keylessFigmaSourceNameCursor++] || 'Figma file';
      if (identity && figmaSourceIdentities.has(identity)) continue;
      if (identity) figmaSourceIdentities.add(identity);
      figmaSourceFiles.push({
        name: sourceName,
        ext: '',
        appFamily: 'figma',
        virtualFigmaSource: true,
        sourceName: null,
        assetOrigin: 'added',
        projectRole: 'source',
        protectedSource: true,
        sourceRecoveryAllowed: false,
        excluded: false,
        figmaScanStatus: Object.prototype.hasOwnProperty.call(FIGMA_SCAN_STATUS_BADGES, trackedFile?.figmaScanStatus)
          ? trackedFile.figmaScanStatus
          : null,
        ...(trackedFile?.figmaScanNote === 'version-not-checked' ? { figmaScanNote: 'version-not-checked' } : {}),
        visualIdentity: identity ? `figma-source:${identity}` : null,
        visualRevision: identity
          ? `figma-source:${identity}:${Object.prototype.hasOwnProperty.call(FIGMA_SCAN_STATUS_BADGES, trackedFile?.figmaScanStatus) ? trackedFile.figmaScanStatus : 'none'}${trackedFile?.figmaScanNote === 'version-not-checked' ? ':version-not-checked' : ''}`
          : null,
      });
  }
  const sourceFiles = orderWorkingSourcePresentation(project, [...physicalSourceFiles, ...figmaSourceFiles]);
  const existingAssets = files.filter(file => (
    file && file.protectedSource !== true && file.projectRole !== 'source' && file.assetOrigin === 'existing'
  ));
  // Files excluded from Needs Review are remembered as Excluded rows of Added
  // origin; they use the same virtualized list as every other added asset.
  const excludedPendingAssets = state.assetWorkspace?.projectId === project.id &&
    Array.isArray(state.assetWorkspace.excludedPendingFiles)
    ? state.assetWorkspace.excludedPendingFiles.filter(file => file && file.excludedPending === true)
    : [];
  const addedAssets = [...files.filter(file => (
    file && file.protectedSource !== true && file.projectRole !== 'source' &&
    file.assetOrigin !== 'existing'
  )), ...excludedPendingAssets];

  renderAssetPanelList($('#working-assets-list'), project, sourceFiles, {
    figmaContext,
    deferRender: state.selectedProjectId === project.id,
    protectedSource: true,
    emptyMessage: 'No working files tracked yet.',
    previewPriority: state.assetReviewOpen ? 10 : 0,
    loadVisual: false,
  });
  const semanticCounts = state.assetWorkspace?.projectId === project.id ? state.assetWorkspace.semanticCounts : null;
  const workingCount = semanticCounts ? semanticCounts.selectedWorkingSources + figmaSourceFiles.length : null;
  const workingTotal = semanticCounts ? semanticCounts.selectedWorkingSources + semanticCounts.excludedWorkingSources + semanticCounts.invalidWorkingSources + figmaSourceFiles.length : sourceFiles.length;
  setAssetPanelCount($('#working-assets-count'), Number.isSafeInteger(workingCount) ? workingCount : sourceFiles.length, workingTotal);

  renderAssetPanelList($('#project-file-list'), project, sourceFiles, {
    figmaContext,
    deferRender: state.selectedProjectId === project.id,
    protectedSource: true,
    emptyMessage: 'Add a project file to begin.',
    previewPriority: state.assetReviewOpen ? 10 : 0,
    loadVisual: false,
  });
  renderAssetPanelList($('#existing-assets-list'), project, existingAssets, {
    figmaContext,
    virtualized: true,
    deferRender: true,
    emptyMessage: 'No existing assets found.',
    previewPriority: state.assetReviewOpen ? 0 : 10,
    loadVisual: false,
    selectable: true,
  });
  renderAssetPanelList($('#added-assets-list'), project, addedAssets, {
    figmaContext,
    virtualized: true,
    deferRender: true,
    emptyMessage: options.hasActiveCandidates
      ? 'No package-ready assets.'
      : 'No added assets.',
    previewPriority: state.assetReviewOpen ? 0 : 10,
    loadVisual: false,
    selectable: true,
  });

  setAssetPanelCount($('#project-file-count'), Number.isSafeInteger(workingCount) ? workingCount : sourceFiles.length, workingTotal);
  const includedExistingCount = existingAssets.filter(isPresentedAssetIncluded).length;
  setAssetPanelCount($('#existing-assets-count'), includedExistingCount, existingAssets.length);
  const includedAddedCount = addedAssets.filter(isPresentedAssetIncluded).length;
  setAssetPanelCount($('#added-assets-count'), includedAddedCount, addedAssets.length);

  const pendingFiles = composePendingReviewFiles(project, state.assetWorkspace?.projectId === project.id
    ? state.assetWorkspace.pendingFiles : []);
  const pendingReviewFiles = $('#pending-file-list')?.__assetReviewAllItems || [];
  state.assetReviewLogicalItems = {
    working: sourceFiles,
    existing: existingAssets,
    added: addedAssets,
    missing: pendingReviewFiles,
  };
  renderAssetDashboard(project, sourceFiles, existingAssets, addedAssets, pendingFiles, figmaSourceFiles.length);
  $('#existing-assets-section')?.classList.toggle('hidden', existingAssets.length === 0);
  $('#working-assets-section')?.classList.toggle('hidden', sourceFiles.length === 0);
  restoreAssetReviewBatchControls(project);
  applyAssetReviewFilter();
  $('#project-dashboard')?.classList.toggle('hidden', state.assetReviewOpen === true);
  $('#asset-review-workspace')?.classList.toggle('hidden', state.assetReviewOpen !== true);
}

// Compatibility helper retained for focused renderer tests and non-project empty states.
function renderFileList(files, options = {}) {
  const container = $('#file-list');
  if (!container) return;
  container.innerHTML = '';
  if (!Array.isArray(files) || files.length === 0) {
    const message = options.hasActiveCandidates
      ? 'No package-ready files.'
      : 'No files tracked.';
    container.innerHTML = `<div class="files-empty">${escapeHtml(message)}</div>`;
    return;
  }
  const project = state.projects.find(item => item.id === state.selectedProjectId) || {
    id: state.selectedProjectId,
    files,
    excludedAssetKeys: [],
  };
  const figmaContext = projectHasFigmaContext(project);
  for (const file of files) container.appendChild(createAssetFileRow(project, file, {
    figmaContext,
    protectedSource: file?.protectedSource === true || file?.projectRole === 'source',
  }));
}

const PENDING_APP_LABELS = {
  illustrator: 'Illustrator',
  photoshop: 'Photoshop',
  indesign: 'InDesign',
  figma: 'Figma',
  powerpoint: 'PowerPoint',
  presentation: 'Presentation',
  keynote: 'Keynote',
  sketch: 'Sketch',
  'adobe-xd': 'Adobe XD',
  affinity: 'Affinity',
};

const FILE_APP_PRESENTATION = {
  illustrator: { label: 'Illustrator', mark: 'Ai', className: 'illustrator' },
  photoshop: { label: 'Photoshop', mark: 'Ps', className: 'photoshop' },
  indesign: { label: 'InDesign', mark: 'Id', className: 'indesign' },
  figma: { label: 'Figma', mark: 'F', className: 'figma' },
  powerpoint: { label: 'PowerPoint', mark: 'P', className: 'powerpoint' },
  presentation: { label: 'Presentation', mark: 'P', className: 'powerpoint' },
  keynote: { label: 'Keynote', mark: 'K', className: 'keynote' },
  sketch: { label: 'Sketch', mark: 'S', className: 'sketch' },
  'adobe-xd': { label: 'Adobe XD', mark: 'Xd', className: 'adobe-xd' },
  affinity: { label: 'Affinity', mark: 'Af', className: 'affinity' },
  generic: { label: '', mark: '', className: 'generic' },
};

function getAppFamilyFromExtension(file) {
  const ext = getFileExtension(file);
  if (['.ai', '.eps', '.svg'].includes(ext)) return 'illustrator';
  if (['.psd', '.psb', '.pxd'].includes(ext)) return 'photoshop';
  if (['.indd', '.idml'].includes(ext)) return 'indesign';
  if (ext === '.fig') return 'figma';
  if (['.ppt', '.pptx', '.pptm'].includes(ext)) return 'powerpoint';
  if (['.key', '.keynote'].includes(ext)) return 'keynote';
  if (ext === '.sketch') return 'sketch';
  if (ext === '.xd') return 'adobe-xd';
  if (['.afdesign', '.afphoto', '.afpub'].includes(ext)) return 'affinity';
  return null;
}

function getFileAppPresentation(file, project = null, figmaContext) {
  let family = file && typeof file.appFamily === 'string' ? file.appFamily : null;
  if (family === 'presentation') {
    const sourceFamily = getAppFamilyFromExtension({
      name: sanitizeRendererSourceName(file?.sourceName),
    });
    const fileFamily = getAppFamilyFromExtension(file);
    family = ['keynote', 'powerpoint'].includes(sourceFamily)
      ? sourceFamily
      : (['keynote', 'powerpoint'].includes(fileFamily) ? fileFamily : 'presentation');
  }
  if (!family && (figmaContext ?? projectHasFigmaContext(project)) && file?.projectRole === 'asset' && file?.assetOrigin) {
    family = file.sourceName ? null : getAppFamilyFromExtension(file);
  }
  family = family || getAppFamilyFromExtension(file) || 'generic';
  return { family, ...(FILE_APP_PRESENTATION[family] || FILE_APP_PRESENTATION.generic) };
}

function createAppOriginLabel(file, project, { includeSource = true, figmaContext } = {}) {
  const app = getFileAppPresentation(file, project, figmaContext);
  const currentParents = Array.isArray(file?.currentWorkingSources) ? file.currentWorkingSources.map(source => sanitizeRendererSourceName(source.name)).filter(Boolean) : null;
  const safeSourceName = currentParents ? currentParents.join(', ') : sanitizeRendererSourceName(file?.sourceName);
  if (app.family === 'generic' && !safeSourceName) return null;
  const wrapper = document.createElement('div');
  wrapper.className = `file-origin${app.family === 'generic' ? ' file-origin-context-only' : ''}`;
  const label = document.createElement('span');
  label.className = 'file-origin-label';
  if (app.family !== 'generic') {
    const mark = document.createElement('span');
    mark.className = `file-origin-mark ${app.className}`;
    mark.textContent = app.mark;
    mark.setAttribute('aria-hidden', 'true');
    wrapper.appendChild(mark);
  }
  const sourceName = includeSource && app.family !== 'figma' && safeSourceName
    ? ` · ${currentParents?.length > 1 ? 'Shared by ' : currentParents?.length ? 'Used by ' : ''}${safeSourceName}`
    : '';
  const figmaScope = app.family === 'figma' && (figmaContext ?? projectHasFigmaContext(project))
    ? ` · ${getProjectFigmaScopeMode(project) === 'entire-file' ? 'Entire File' : 'Current Page'}`
    : '';
  label.textContent = app.family === 'generic'
    ? `${currentParents?.length > 1 ? 'Shared by ' : currentParents?.length ? 'Used by ' : ''}${safeSourceName}`
    : `${app.label}${sourceName || figmaScope}`;
  label.title = label.textContent + (currentParents && file?.sourceName ? ` · Originally captured from ${sanitizeRendererSourceName(file.sourceName)}` : '');
  wrapper.appendChild(label);
  return wrapper;
}

function appendAppOriginLabel(parent, file, project, options = {}) {
  const originLabel = createAppOriginLabel(file, project, options);
  if (originLabel) parent.appendChild(originLabel);
  return originLabel;
}

function getPendingCaptureState(file) {
  const stateValue = file && typeof file.captureState === 'string' ? file.captureState : '';
  if (stateValue === 'needs-save') return 'needs-save';
  if (stateValue === 'observed') return 'observed';
  return 'pending';
}

function getPendingAppLabel(file) {
  const appFamily = file && file.captureEvidence && file.captureEvidence.appFamily;
  return PENDING_APP_LABELS[appFamily] || null;
}

function getPendingFileReason(file) {
  const stateValue = getPendingCaptureState(file);
  const evidence = (file && file.captureEvidence) || {};
  const appLabel = getPendingAppLabel(file);

  if (stateValue === 'needs-save') {
    const safeSourceName = sanitizeRendererSourceName(evidence.sourceName);
    if (safeSourceName) return `Linked asset observed from ${safeSourceName}. Save to make package-ready.`;
    if (appLabel) return `Observed in ${appLabel}. Save to make package-ready.`;
    return 'Save to make package-ready.';
  }

  if (stateValue === 'observed') {
    return appLabel ? `Observed in ${appLabel}.` : 'Opened during this session.';
  }

  return appLabel ? `Found in ${appLabel}. Crate isn’t sure it belongs.` : 'Crate isn’t sure it belongs.';
}

// ===== Needs Save summary =====
// One sentence shared by the Review Assets alert, the dashboard banner and
// Package Review. It uses only what each Needs Save row already shows: the
// sanitized source name and the app label. Rows without a source name count
// as one more file, so the sentence never names only part of what to save.
function getNeedsSaveFiles(files) {
  return (Array.isArray(files) ? files : []).filter(file => getPendingCaptureState(file) === 'needs-save');
}

// A working file with unsaved changes is listed as its own Needs Save row next
// to its new linked assets. It is the file to save, not a linked asset.
function isNeedsSaveWorkingFile(file) {
  return file?.captureReason === 'unsaved-source-needs-save' ||
    file?.captureEvidence?.reason === 'unsaved-source-needs-save';
}

function getNeedsSaveTarget(needsSaveFiles) {
  const names = [];
  let unnamed = false;
  for (const file of needsSaveFiles) {
    const name = sanitizeRendererSourceName(file?.captureEvidence?.sourceName) ||
      (isNeedsSaveWorkingFile(file) ? sanitizeRendererSourceName(file?.name) : null);
    if (!name) unnamed = true;
    else if (!names.includes(name)) names.push(name);
  }
  const apps = [...new Set(needsSaveFiles.map(getPendingAppLabel).filter(Boolean))];
  const app = apps.length === 1 && !needsSaveFiles.some(file => !getPendingAppLabel(file)) ? apps[0] : null;
  const others = names.length - 1 + (unnamed ? 1 : 0);
  if (names.length && others > 0) return `${names[0]} and ${others} other file${others === 1 ? '' : 's'}`;
  if (names.length) return app ? `${names[0]} in ${app}` : names[0];
  if (app) return `your file in ${app}`;
  // Rows from more than one app (known or not) are more than one file.
  const unknownApp = needsSaveFiles.some(file => !getPendingAppLabel(file));
  return apps.length > 1 || (apps.length === 1 && unknownApp) ? 'your working files' : 'your working file';
}

// The banner's pronoun follows its "N assets need save" row count. The alert
// counts linked assets only; when only working files need saving it says "it"
// or "them".
function getNeedsSaveSentence(needsSaveFiles, { pronoun = false } = {}) {
  const linked = needsSaveFiles.filter(file => !isNeedsSaveWorkingFile(file)).length;
  const count = pronoun || linked === 0 ? needsSaveFiles.length : linked;
  const assets = pronoun || linked === 0
    ? (count === 1 ? 'it' : 'them')
    : (count === 1 ? 'this linked asset' : `these ${count} linked assets`);
  return `Save ${getNeedsSaveTarget(needsSaveFiles)} to add ${assets} to the package.`;
}

function fillNeedsSaveReminder(element, copy) {
  element.replaceChildren();
  if (!copy) return;
  const title = document.createElement('span');
  title.className = 'modal-reminder-title';
  title.textContent = 'Needs Save';
  const body = document.createElement('span');
  body.className = 'modal-reminder-copy';
  body.textContent = copy;
  element.appendChild(title);
  element.appendChild(body);
}

// The Review Assets alert is a persistent polite live region. Its content is
// rewritten only when the sentence changes, so an unchanged re-render is not
// announced again.
function renderNeedsSaveAlert(visiblePendingFiles) {
  const element = $('#needs-save-alert');
  if (!element) return;
  const needsSave = getNeedsSaveFiles(visiblePendingFiles);
  const copy = needsSave.length ? getNeedsSaveSentence(needsSave) : '';
  if (element.dataset.needsSaveCopy === copy) return;
  element.dataset.needsSaveCopy = copy;
  element.classList.toggle('modal-reminder', !!copy);
  element.classList.toggle('is-thin', !!copy);
  fillNeedsSaveReminder(element, copy);
}

function createFileRow(file) {
  const project = state.projects.find(item => item.id === state.selectedProjectId) || {
    id: state.selectedProjectId,
  };
  return createAssetFileRow(project, file, {
    protectedSource: file && (file.protectedSource === true || file.projectRole === 'source'),
  });
}

// ===== Render Pending (Tier 2) Files =====
function renderPendingFiles(project, presentedPendingFiles = null) {
  const section = $('#pending-section');
  const list = $('#pending-file-list');
  if (!section || !list) return;
  setAssetReviewProject(project.id);

  const pending = composePendingReviewFiles(project, presentedPendingFiles);
  pending.forEach(getRendererItemKey);

  if (pending.length === 0) {
    section.classList.add('hidden');
    resetVirtualAssetList(list);
    reconcileKeyedList(list, [], () => null);
    return;
  }

  section.classList.remove('hidden');
  setCountText('pending-assets-count', pending.length);
  // [+] and [x] appear exactly on the rows Include All / Exclude All count.
  const decisionTargets = new Set(getPendingAssetsForBatchDecision(project)
    .map(candidate => candidate.target).filter(Boolean));
  const buildPendingRow = (file, index, lookup) => {
    const row = document.createElement('div');
    row.className = 'pending-file';
    row.setAttribute('role', 'listitem');
    row.dataset.assetCategory = 'missing';
    row.dataset.assetSearch = getAssetReviewSearchText(file);
    const selected = state.assetReviewSelectedKey === getRendererItemKey(file);
    row.tabIndex = 0;
    row.setAttribute('aria-selected', String(selected));
    row.classList.toggle('is-selected', selected);
    const select = () => {
      state.assetReviewSelectedKey = row.dataset.renderKey || getRendererItemKey(file);
      renderVirtualAssetList(list, list.__assetReviewVirtualState.items, list.__assetReviewVirtualState.build);
    };
    row.addEventListener('click', event => {
      if (event.target?.closest?.('button')) return;
      select();
    });
    row.addEventListener('keydown', event => {
      // Enter and Space on a row button must press that button, not select the row.
      if (event.target?.closest?.('button')) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      select();
    });
    const reason = getPendingFileReason(file);
    const stateLabel = getPendingCaptureState(file) === 'needs-save'
      ? 'Needs Save'
      : (getPendingCaptureState(file) === 'observed' ? 'Opened' : 'Include or Exclude');
    const decisionTarget = getPendingCaptureState(file) === 'pending' ? getPendingDecisionTarget(file) : null;
    const decidable = !!decisionTarget && decisionTargets.has(decisionTarget);

    row.appendChild(createFileVisual(project.id, file, { loadVisual: false }));
    const copy = document.createElement('span');
    copy.className = 'pending-file-copy';
    const name = document.createElement('span');
    name.className = 'app-file-name pending-file-name';
    name.textContent = file.name || 'Untitled file';
    name.title = name.textContent;
    const reasonElement = document.createElement('span');
    reasonElement.className = 'pending-file-reason';
    const coverage = getWorkingSourceWatchPresentation(project, file, lookup);
    reasonElement.textContent = coverage ? `${coverage.label} · ${reason}` : reason;
    if (coverage) {
      reasonElement.title = `${coverage.label}. ${coverage.detail} ${reason}`;
      reasonElement.setAttribute('aria-label', reasonElement.title);
    }
    copy.appendChild(name);
    copy.appendChild(reasonElement);
    row.appendChild(copy);

    const stateBadge = document.createElement('span');
    stateBadge.className = 'pending-state-badge';
    stateBadge.textContent = stateLabel;
    row.appendChild(stateBadge);

    if (decidable) {
      const displayName = file.name || 'Untitled file';
      const actions = document.createElement('div');
      actions.className = 'pending-row-actions';
      lookup.pendingBlocked ??= accountStatus.canUseWorkspace === false ||
        rendererActionsInFlight.has(`asset-review-batch:${project.id}`) ||
        lookup.project?.id !== project.id || !getCurrentAssetReviewBatchWorkspace(lookup.project);
      for (const [kind, decision] of [['include', 'include'], ['exclude', 'skip']]) {
        const button = createRowIconButton(kind, `${kind === 'include' ? 'Include' : 'Exclude'} ${displayName}`, 'pending-row-action');
        button.disabled = lookup.pendingBlocked;
        button.addEventListener('click', event => {
          event.stopPropagation();
          void submitPendingAssetDecision(decision, project.id, decisionTarget, button);
        });
        actions.appendChild(button);
      }
      row.classList.add('has-row-actions');
      row.appendChild(actions);
    }

    return row;
  };
  list.__assetReviewAllItems = pending;
  renderVirtualAssetList(list, pending, buildPendingRow);
}

// ===== Account (workspace access requires a verified session) =====
let accountStatus = { revision: -1, state: 'checking', identity: null, message: '' };
let cancellingSignInRevision = null;
let accountStartupLoaded = false;
let accountWorkspaceEpoch = 0;
let accountWelcomeOpener = null;
function accountFocusAvailable(element) {
  if (!element || element.disabled || !element.isConnected) return false;
  for (let node = element; node; node = node.parentElement) {
    if (node.hidden || node.inert || node.classList?.contains('hidden')) return false;
  }
  return true;
}
function renderAccount() {
  const status = accountStatus;
  const labels = { signed_out: 'Signed out', unconfigured: 'Account sign-in is not configured in this build yet.', waiting: 'Finish signing in in your browser', verifying: 'Verifying your sign-in…', checking: 'Checking your saved sign-in…', signed_in: 'Signed in', offline: 'Offline · last known account', expired: 'Sign in again', error: 'Account needs attention' };
  const stateLabel = $('#account-state'); if (!stateLabel) return;
  stateLabel.textContent = labels[status.state] || 'Account unavailable';
  $('#account-identity').textContent = status.identity?.email || '';
  const accountName = $('#account-name'); if (accountName) accountName.textContent = status.identity?.name || 'Not set';
  const details = $('#account-details'); if (details) details.hidden = !status.identity;
  stateLabel.dataset.state = status.state;
  $('#account-methods').textContent = status.identity?.methods?.length ? status.identity.methods.map(method => method === 'google' ? 'Google' : 'Email').join(' · ') : 'Unavailable';
  $('#account-message').textContent = status.message || '';
  const pending = ['waiting', 'verifying'].includes(status.state);
  $('#account-signin').classList.toggle('hidden', pending || status.state === 'signed_in');
  $('#account-signin').disabled = ['unconfigured', 'checking'].includes(status.state);
  $('#account-signin').textContent = ['error','expired','offline'].includes(status.state) ? 'Sign in again' : 'Sign in via browser';
  $('#account-reopen').classList.toggle('hidden', status.state !== 'waiting');
  $('#account-cancel').classList.toggle('hidden', !pending);
  $('#account-retry').classList.toggle('hidden', status.state !== 'offline');
  $('#account-manage').classList.toggle('hidden', !status.identity || pending);
  $('#account-signout').classList.toggle('hidden', !status.identity && !['error','expired'].includes(status.state));
  const welcome = $('#account-welcome');
  if (welcome) {
    const hide = status.canUseWorkspace === true;
    const wasVisible = !welcome.classList.contains('hidden');
    const hadFocus = welcome.contains(document.activeElement);
    welcome.classList.toggle('hidden', hide);
    $('#app').classList.toggle('account-onboarding', !hide);
    setModalBackgroundState(!hide);
    for (const modal of document.querySelectorAll('.modal-overlay')) modal.inert = !hide;
    $('#welcome-account-state').textContent = labels[status.state] || 'Account unavailable';
    $('#welcome-account-message').textContent = status.message || '';
    $('#welcome-signin').classList.toggle('hidden', pending);
    $('#welcome-signin').disabled = ['unconfigured', 'checking'].includes(status.state);
    $('#welcome-reopen').classList.toggle('hidden', status.state !== 'waiting');
    $('#welcome-cancel').classList.toggle('hidden', !pending);
    $('#welcome-retry').classList.toggle('hidden', status.state !== 'offline');
    $('#welcome-signout').classList.toggle('hidden', pending || (!status.identity && !['error','expired'].includes(status.state)));
    if (hide && hadFocus) (accountFocusAvailable(accountWelcomeOpener) ? accountWelcomeOpener : document.querySelector('.app-tab[data-tab="projects"]'))?.focus();
    if (!hide && (!wasVisible || !welcome.contains(document.activeElement) || !accountFocusAvailable(document.activeElement))) ($('#welcome-signin').disabled ? welcome : status.state === 'waiting' ? $('#welcome-reopen') : status.state === 'verifying' ? $('#welcome-cancel') : $('#welcome-signin')).focus();
  }
}
async function runAccountAction(method) {
  const cancelRevision = method === 'cancelAccountSignIn' ? accountStatus.revision : null;
  if (cancelRevision !== null) {
    if (!['waiting', 'verifying'].includes(accountStatus.state) || cancellingSignInRevision === cancelRevision) return;
    cancellingSignInRevision = cancelRevision;
  }
  if (method === 'beginAccountSignIn') {
    if ($('#account-welcome').classList.contains('hidden')) accountWelcomeOpener = document.activeElement;
  }
  try { const snapshot = await window.crate[method](); acceptAccountSnapshot(snapshot); }
  catch (_) { accountStatus = { ...accountStatus, message: 'Account request could not complete. Try again.' }; }
  finally { if (cancelRevision !== null && cancellingSignInRevision === cancelRevision) cancellingSignInRevision = null; }
  renderAccount();
}
function acceptAccountSnapshot(snapshot) {
  if (snapshot.revision < accountStatus.revision) return;
  const newerSnapshot = snapshot.revision > accountStatus.revision;
  const wasAllowed = accountStatus.canUseWorkspace === true;
  const previousId = accountStatus.identity?.id;
  accountStatus = snapshot;
  if (!snapshot.canUseWorkspace || previousId !== snapshot.identity?.id) {
    accountWorkspaceEpoch++;
    pendingProjectRefreshIds.clear();
    projectRefreshFollowUp = null;
    if (typeof clearDeferredHiddenRefresh === 'function') clearDeferredHiddenRefresh();
    // No Figma progress line outlives the account it belonged to.
    for (const projectId of Object.keys(state.figmaScanProgress)) clearFigmaScanProgressRow(projectId);
    for (const projectId of Object.keys(state.figmaProjectScansInFlight || {})) setFigmaProjectScanInFlight(projectId, false);
    projectCreationFollowUpRead?.detach();
    detachProjectCreationRecoveryRead();
  }
  if (wasAllowed && (!snapshot.canUseWorkspace || previousId !== snapshot.identity?.id)) {
    // Retire the same modal/selection leases as a project switch, preserving
    // the local selection and records without associating them with an account.
    projectRefreshGeneration += 1;
    projectListReadEpoch += 1;
    assetWorkspaceRequestGeneration += 1;
    assetWorkspaceRequestId += 1;
    state.assetWorkspace = null;
    if (typeof setAssetReviewProject === 'function') setAssetReviewProject(null);
    state.assetReviewQuery = '';
    state.assetReviewFilter = 'all';
    const search = typeof $ === 'function' ? $('#asset-review-search') : null;
    if (search) search.value = '';
    // The previous account's save instruction and banner name its files:
    // retire them too.
    renderNeedsSaveAlert([]);
    resetProjectReviewBanner();
    notificationPackageTriggerId += 1;
    notificationPackageTriggerInFlight = false;
    setSelectedProject(state.selectedProjectId, { invalidate: true, restoreFocus: false });
  }
  // Account reentry may remove inert before its workspace reload resolves.
  // Reconcile the retired receipt synchronously before exposing those controls.
  reconcileCurrentAssetReviewBatchControls();
  renderAccount();
  if (projectCreationPhase === 'reconciling') {
    if (newerSnapshot) void requestProjectCreationRecovery();
  } else if (accountStartupLoaded && snapshot.canUseWorkspace && (!wasAllowed || previousId !== snapshot.identity?.id)) void loadAccountWorkspace();
}
async function initializeAccountUI() {
  initializeSettingsNavigation();
  renderAccount();
  if (!window.crate?.getAccount) return;
  window.crate.onAccountChanged(acceptAccountSnapshot);
  const actions = { 'account-signin': 'beginAccountSignIn', 'account-reopen': 'reopenAccountBrowser', 'account-cancel': 'cancelAccountSignIn', 'account-signout': 'signOutAccount', 'account-manage': 'manageAccount', 'account-retry': 'refreshAccount', 'welcome-signin': 'beginAccountSignIn', 'welcome-reopen': 'reopenAccountBrowser', 'welcome-cancel': 'cancelAccountSignIn', 'welcome-retry': 'refreshAccount', 'welcome-signout': 'signOutAccount' };
  for (const [id, method] of Object.entries(actions)) document.getElementById(id)?.addEventListener('click', () => runAccountAction(method));
  for (const panel of document.querySelectorAll('.account-panel, .account-welcome')) panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && ['waiting','verifying'].includes(accountStatus.state)) { event.preventDefault(); void runAccountAction('cancelAccountSignIn'); }
  });
  await runAccountAction('getAccount');
}

function initializeSettingsNavigation() {
  const tabs = [...document.querySelectorAll('[data-settings-tab]')];
  const select = (tab, focus = false) => {
    tabNavigationEpoch += 1;
    for (const candidate of tabs) {
      const active = candidate === tab;
      candidate.setAttribute('aria-selected', String(active));
      candidate.tabIndex = active ? 0 : -1;
      const panel = document.getElementById(candidate.getAttribute('aria-controls'));
      if (panel) panel.hidden = !active;
    }
    if (focus) tab.focus();
  };
  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab);
      const next = event.key === 'ArrowDown' ? (index + 1) % tabs.length
        : event.key === 'ArrowUp' ? (index + tabs.length - 1) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
      if (next >= 0) { event.preventDefault(); select(tabs[next], true); }
    });
  }
}

// ===== Render Settings =====
function renderSettingsControls() {
  $('#input-naming-template').value = state.settings.namingTemplate || DEFAULT_NAMING_TEMPLATE;
  $('#toggle-notifications').checked = state.settings.notifications || false;
  $('#toggle-existing-assets-notifications').checked = state.settings.existingAssetsNotifications !== false;
  $('#toggle-needs-save-notifications').checked = state.settings.needsSaveNotifications !== false;
  $('#toggle-diagnostic-report').checked = state.settings.includeDiagnosticReport === true;
  $('#toggle-package-details').checked = state.settings.showPackageDetails !== false;
  $('#toggle-package-folders').checked = getPackageOutputLayoutMode() === PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION;

  const used = Number(state.usage.packagesThisMonth) || 0;
  const packageLimit = Number(state.usage.packageLimit || state.usage.limit) || 10;
  const planId = state.usage.planId || 'free';
  const planTitle = $('#plan-title');
  const planBadge = $('#plan-badge');
  if (planTitle) planTitle.textContent = 'Package usage';
  $('#plan-info').textContent = `${packageLimit} packages/month \u00B7 ${used}/${packageLimit} used`;
  if (planBadge) {
    const isClosedBeta = planId === 'closed-beta';
    planBadge.textContent = isClosedBeta ? 'Beta tester' : 'This Mac';
    planBadge.className = `quota-state-badge ${isClosedBeta ? 'beta' : 'upgrade'}`;
  }
  const limitState = $('#quota-limit-state');
  if (limitState) {
    const isBlocked = used >= packageLimit;
    limitState.textContent = isBlocked ? 'Blocked' : 'Available';
    limitState.className = `quota-state-badge ${isBlocked ? 'blocked' : 'available'}`;
  }

  updateSettingsNamingPreview();
}

async function renderSettings() {
  try {
    const [settings, usage] = await Promise.all([
      window.crate.getSettings(),
      window.crate.getUsage(),
    ]);
    state.settings = settings && typeof settings === 'object' ? settings : {};
    state.usage = usage && typeof usage === 'object' ? usage : {};
  } catch (e) {
    logRendererError('settings refresh failed', e);
  }

  renderSettingsControls();
  renderAccount();
  renderFigmaSettings().catch((e) => logRendererError('Figma settings refresh failed', e));
}

// ===== Figma Settings =====
async function renderFigmaSettings() {
  const connected = $('#figma-connected');
  const disconnected = $('#figma-disconnected');
  let status = { connected: false };

  try {
    status = await window.crate.getFigmaStatus();
  } catch (e) {
    logRendererError('Figma status refresh failed', e);
  }

  if (status.connected) {
    connected.classList.remove('hidden');
    disconnected.classList.add('hidden');

    // Update project-link stats
    const projectCountEl = $('#figma-project-count');
    const assetCountEl = $('#figma-asset-count');

    if (projectCountEl) {
      projectCountEl.textContent = status.activeProjectCount || 0;
    }
    if (assetCountEl) {
      assetCountEl.textContent = status.totalFigmaAssets || 0;
    }
    const scopeHintEl = $('#figma-scope-hint');
    if (scopeHintEl) scopeHintEl.classList.toggle('hidden', status.metaScopeMissing !== true);
  } else {
    connected.classList.add('hidden');
    disconnected.classList.remove('hidden');
  }
}

function updateSettingsNamingPreview() {
  const template = $('#input-naming-template').value;
  const preview = resolveNamingTemplate(template, 'BrandRefresh');
  $('#settings-naming-preview').textContent = preview;
}

// ===== Render Footer =====
function renderFooter() {
  const used = Number(state.usage.packagesThisMonth) || 0;
  const packageLimit = Number(state.usage.packageLimit || state.usage.limit) || 10;
  const planTitle = $('#sidebar-plan-title');
  if (planTitle) planTitle.textContent = 'Package usage';
  $('#footer-usage').textContent = `${used} of ${packageLimit} packages used this month`;
}

function getPackageLimitFocusableElements() {
  const modal = $('#modal-upgrade');
  if (!modal) return [];
  if (typeof modal.querySelectorAll === 'function') {
    return [...modal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter(element => !element.disabled && element.getAttribute?.('aria-hidden') !== 'true');
  }
  const dismissButton = $('#btn-dismiss-upgrade');
  return dismissButton && !dismissButton.disabled ? [dismissButton] : [];
}

function hidePackageLimitModal({ restoreFocus = true } = {}) {
  const modal = $('#modal-upgrade');
  if (!modal) return;
  modal.classList.add('hidden');
  modal.removeEventListener('keydown', handlePackageLimitKeydown);
  releaseModalLease('modal-upgrade');
  setModalBackgroundState(false);
  const opener = upgradeModalOpener;
  upgradeModalOpener = null;
  if (restoreFocus && opener && typeof opener.focus === 'function') opener.focus();
}

function handlePackageLimitKeydown(event) {
  const modal = $('#modal-upgrade');
  if (!modal || modal.classList.contains('hidden')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    hidePackageLimitModal();
    return;
  }
  if (event.key !== 'Tab') return;

  const focusable = getPackageLimitFocusableElements();
  if (focusable.length === 0) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const activeIndex = focusable.indexOf(document.activeElement);
  const movingBeforeFirst = event.shiftKey && activeIndex <= 0;
  const movingPastLast = !event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1);
  if (!movingBeforeFirst && !movingPastLast) return;
  event.preventDefault();
  focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
}

function showPackageLimitModal(result = {}, opener = document.activeElement || null) {
  const lease = claimModalLease('modal-upgrade');
  if (!lease) return false;
  const packageLimit = Number(result.packageLimit || state.usage.packageLimit || state.usage.limit) || 10;
  const title = $('#upgrade-title');
  if (title) title.textContent = `You've used all ${packageLimit} packages`;
  $('#upgrade-days-left').textContent = result.daysLeft;
  const modal = $('#modal-upgrade');
  if (!modal) {
    releaseModalLease('modal-upgrade', lease.sessionId);
    return false;
  }
  state.packageReviewToken = null;
  upgradeModalOpener = opener;
  setModalBackgroundState(true);
  modal.classList.remove('hidden');
  modal.removeEventListener('keydown', handlePackageLimitKeydown);
  modal.addEventListener('keydown', handlePackageLimitKeydown);
  const focusTarget = $('#btn-dismiss-upgrade') || getPackageLimitFocusableElements()[0] || modal;
  focusTarget.focus();
  return true;
}

// ===== Package Flow =====
const PACKAGE_REVIEW_CHANGED_MESSAGE = 'Your project changed. Review the updated files before packaging.';
const PACKAGE_REVIEW_UNAVAILABLE_MESSAGE = 'Some files are unavailable. Resolve them before packaging.';
const PACKAGE_REVIEW_RECOVERY_MESSAGE = 'Packaging could not finish. Review the files and try again.';
const PACKAGE_SCAN_INCOMPLETE_MESSAGE = 'File checks failed. Save the diagnostic, then retry.';
const PACKAGE_LAYOUT_CHANGED_MESSAGE = 'Package organization changed. Review the updated destinations before packaging.';
const PACKAGE_REVIEW_DIAGNOSTIC_PHASES = new Set([
  'pre-package-discovery',
  'pre-package-app-scan',
  'pre-package-scan-in-flight',
  'package-input-scan-wait',
  'prepare-package-review',
]);

function setModalBackgroundState(blocked) {
  const shouldBlock = Boolean(blocked) || accountStatus.canUseWorkspace === false || getVisibleBlockingModalIds().length > 0;
  for (const id of ['app-sidebar', 'app-main']) {
    const element = $(`#${id}`);
    if (!element) continue;
    element.inert = shouldBlock;
    if (shouldBlock) element.setAttribute('aria-hidden', 'true');
    else element.removeAttribute('aria-hidden');
  }
}

function syncPackageReviewReturnControls() {
  for (const id of ['btn-back-package', 'btn-cancel-package']) {
    const button = $(`#${id}`);
    if (button) button.disabled = packageReviewConfirmationInFlight;
  }
  syncPackageDestinationControls();
}

function getPackageReviewFocusableElements() {
  const modal = $('#modal-package');
  if (!modal) return [];
  if (typeof modal.querySelectorAll === 'function') {
    return [...modal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter(element => !element.disabled && element.getAttribute?.('aria-hidden') !== 'true' && !element.closest?.('.hidden'));
  }
  return ['btn-back-package', 'btn-change-dest', 'btn-cancel-package', 'btn-confirm-package']
    .map(id => $(`#${id}`))
    .filter(element => element && !element.disabled);
}

function focusPackageReviewDialog() {
  const reviewDialog = document.querySelector('.package-review-modal');
  if (reviewDialog) reviewDialog.scrollTop = 0;
  const reviewMessage = $('#modal-package-review-message');
  if (reviewMessage && !reviewMessage.classList.contains('hidden') && !reviewMessage.classList.contains('is-empty')) {
    reviewMessage.focus({ preventScroll: true });
    return;
  }
  const cancelButton = $('#btn-back-package') || $('#btn-cancel-package');
  const focusTarget = cancelButton && !cancelButton.disabled
    ? cancelButton
    : getPackageReviewFocusableElements()[0] || $('#modal-package');
  focusTarget?.focus?.({ preventScroll: true });
}

function openPackageReviewDialog(suppliedLease = null) {
  const modal = $('#modal-package');
  if (!modal || !packageReviewModalProjectId || (state.selectedProjectId && packageReviewModalProjectId !== state.selectedProjectId)) return false;
  const lease = suppliedLease || claimModalLease('modal-package');
  if (!lease) return false;
  if (suppliedLease) {
    if (
      packageReviewModalSessionId !== suppliedLease.sessionId ||
      !isCurrentModalLease('modal-package', suppliedLease.sessionId)
    ) return false;
  } else {
    packageReviewModalSessionId = lease.sessionId;
  }
  packageReviewModalSessionId = lease.sessionId;
  if (packageReviewContents) packageReviewContents.lease = lease;
  syncPackageReviewReturnControls();
  setModalBackgroundState(true);
  modal.classList.remove('hidden');
  focusPackageReviewDialog();
  return true;
}

function hidePackageReviewDialog({ restoreFocus = false, preserveOpener = false } = {}) {
  if (packageReviewContents?.expanded) {
    packageReviewContents.expanded = false;
    renderPackageReviewContents();
  }
  if (!preserveOpener) packageReviewContents = null;
  $('#modal-package')?.classList.add('hidden');
  releaseModalLease('modal-package', packageReviewModalSessionId);
  packageReviewModalSessionId = null;
  packageReviewModalProjectId = null;
  packageReviewModalSelectionEpoch = null;
  packageReviewModalRequestId = null;
  setModalBackgroundState(false);
  const opener = packageReviewOpener;
  if (!preserveOpener) packageReviewOpener = null;
  if (restoreFocus && opener && typeof opener.focus === 'function') opener.focus();
  return opener;
}

function getPackageSuccessFocusableElements() {
  const modal = $('#modal-success');
  if (!modal) return [];
  if (typeof modal.querySelectorAll === 'function') {
    return [...modal.querySelectorAll('button:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])')]
      .filter(element =>
        !element.disabled &&
        element.getAttribute?.('aria-hidden') !== 'true' &&
        !element.closest?.('.hidden')
      );
  }
  return ['btn-success-done', 'btn-open-folder']
    .map(id => $(`#${id}`))
    .filter(element => element && !element.disabled);
}

function hidePackageSuccessModal() {
  const modal = $('#modal-success');
  if (!modal) return;
  modal.classList.add('hidden');
  modal.removeEventListener('keydown', handlePackageSuccessKeydown);
  releaseModalLease('modal-success');
  setModalBackgroundState(false);
  const opener = packageReviewOpener;
  packageReviewOpener = null;
  switchTab('projects');
  const projectsTab = document.querySelector('.app-tab[data-tab="projects"]');
  const focusTarget = projectsTab || opener;
  if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
}

function handlePackageSuccessKeydown(event) {
  const modal = $('#modal-success');
  if (!modal || modal.classList.contains('hidden')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    hidePackageSuccessModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = getPackageSuccessFocusableElements();
  if (focusable.length === 0) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const activeIndex = focusable.indexOf(document.activeElement);
  const movingBeforeFirst = event.shiftKey && activeIndex <= 0;
  const movingPastLast = !event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1);
  if (!movingBeforeFirst && !movingPastLast) return;
  event.preventDefault();
  focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
}

function showPackageProgressModal() {
  const modal = $('#modal-progress');
  if (!modal) return false;
  const lease = claimModalLease('modal-progress');
  if (!lease) return false;
  setModalBackgroundState(true);
  modal.classList.remove('hidden');
  modal.focus();
  return true;
}

function hidePackageProgressModal() {
  $('#modal-progress')?.classList.add('hidden');
  releaseModalLease('modal-progress');
  setModalBackgroundState(false);
}

function showPackageSuccessModal() {
  const modal = $('#modal-success');
  if (!modal) return false;
  const lease = claimModalLease('modal-success');
  if (!lease) return false;
  setModalBackgroundState(true);
  modal.classList.remove('hidden');
  modal.removeEventListener('keydown', handlePackageSuccessKeydown);
  modal.addEventListener('keydown', handlePackageSuccessKeydown);
  const focusTarget = $('#btn-success-done') || getPackageSuccessFocusableElements()[0] || modal;
  focusTarget.focus();
  return true;
}

// Tells main a review was abandoned, so Figma changes held for it can land.
// Only for genuine abandonment: packaging consumes its own token.
function notifyPackageReviewClosed(projectId, reviewToken) {
  if (typeof projectId !== 'string' || !projectId || typeof reviewToken !== 'string' || !reviewToken) return;
  try {
    const pending = window.crate?.packageReviewClosed?.(projectId, reviewToken);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (_) {}
}

function cancelPackageReview() {
  if (packageReviewConfirmationInFlight) return;
  notifyPackageReviewClosed(packageReviewModalProjectId || state.selectedProjectId, state.packageReviewToken);
  state.packageReviewToken = null;
  // A refresh may own a newer lease than the still-visible review.
  packageReviewRequestId += 1;
  hidePackageReviewDialog({ restoreFocus: true });
  releaseModalLease('modal-package');
  // Cancellation advances the review epochs. Replace current recovery controls;
  // callbacks retained from the prior presentation must remain stale.
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  const workspace = state.assetWorkspace;
  if (accountStatus.canUseWorkspace && project && !hasModalInteraction() &&
      assetWorkspaceProjectSnapshot === project && workspace?.projectId === project.id &&
      assetWorkspaceLoadedRequestId && assetWorkspaceLoadedRequestId === assetWorkspaceRequestId &&
      !displayOnlyAssetWorkspaces.has(workspace)) {
    renderAssetWorkspace(project, { trackedFigmaFiles: workspace.trackedFigmaFiles,
      hasActiveCandidates: (workspace.pendingFiles || []).some(file => file.excluded !== true) }, workspace.files);
  } else if (accountStatus.canUseWorkspace && project && !hasModalInteraction() && !workingSourceRecoveryOwner) {
    // A review may have replaced the project snapshot. Obtain new authority
    // instead of promoting cached display rows into actionable controls.
    return renderFiles();
  }
}

function changePackageReviewSelection() {
  if (packageReviewConfirmationInFlight || !packageReviewModalProjectId ||
      packageReviewModalProjectId !== state.selectedProjectId ||
      packageReviewModalSelectionEpoch !== projectSelectionEpoch) return;
  notifyPackageReviewClosed(packageReviewModalProjectId, state.packageReviewToken);
  state.packageReviewToken = null;
  state.assetReviewOpen = true;
  packageReviewRequestId += 1;
  hidePackageReviewDialog();
  releaseModalLease('modal-package');
  switchTab('current-project');
  openAssetReviewWorkspace();
}

function cancelPackageReviewEnd() {
  if (packageReviewContents) packageReviewContents.endScrollTop = null;
}

function handlePackageReviewKeydown(event) {
  const modal = $('#modal-package');
  if (!modal || modal.classList.contains('hidden')) return;
  const contents = packageReviewContents;
  if (contents?.expanded && contents.pendingBatch) {
    const region = $('#package-review-contents');
    if (event.key === 'End' && region && event.target === region && document.activeElement === region &&
        !event.defaultPrevented && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      // Native End stops at the rows already present. Move there now and
      // finish the jump once, when the last batch has been appended.
      event.preventDefault();
      region.scrollTop = region.scrollHeight;
      contents.endScrollTop = region.scrollTop;
      return;
    }
    if (['Home', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', ' ', 'Tab'].includes(event.key)) {
      cancelPackageReviewEnd();
    }
  }
  if (event.key === 'Escape') {
    if (packageReviewConfirmationInFlight) return;
    event.preventDefault();
    return cancelPackageReview();
  }
  if (event.key !== 'Tab') return;

  const focusable = getPackageReviewFocusableElements();
  if (focusable.length === 0) {
    event.preventDefault();
    modal.focus();
    return;
  }
  const activeIndex = focusable.indexOf(document.activeElement);
  const movingBeforeFirst = event.shiftKey && activeIndex <= 0;
  const movingPastLast = !event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1);
  if (!movingBeforeFirst && !movingPastLast) return;
  event.preventDefault();
  focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
}

function getPackageDestinationLabel(outputPath) {
  return typeof outputPath === 'string' && outputPath ? 'Selected output folder' : 'Choose a folder before packaging';
}

function syncPackageDestinationControls() {
  const button = $('#btn-change-dest');
  if (button) {
    button.textContent = packageDestinationPicker ? 'Choosing…' : state.packageOutputPath ? 'Change Folder' : 'Choose Folder';
    button.disabled = Boolean(packageDestinationPicker) || packageReviewConfirmationInFlight;
    button.setAttribute('aria-busy', String(Boolean(packageDestinationPicker)));
  }
  const confirmButton = $('#btn-confirm-package');
  if (confirmButton) confirmButton.disabled = Boolean(packageDestinationPicker) || packageReviewConfirmationInFlight || !state.packageReviewToken;
}

function acquirePackageDestinationPicker(operation) {
  if (packageDestinationPicker) return false;
  packageDestinationPicker = operation;
  syncPackageDestinationControls();
  return true;
}

function releasePackageDestinationPicker(operation) {
  if (packageDestinationPicker !== operation) return;
  packageDestinationPicker = null;
  syncPackageDestinationControls();
}

async function choosePackageDestination() {
  const modal = $('#modal-package');
  if (packageDestinationPicker || packageReviewConfirmationInFlight || accountStatus.canUseWorkspace !== true ||
      !packageReviewModalSessionId || !packageReviewModalProjectId || modal?.classList.contains('hidden') ||
      packageReviewModalProjectId !== state.selectedProjectId || packageReviewModalSelectionEpoch !== projectSelectionEpoch ||
      packageReviewModalRequestId !== packageReviewRequestId || !isCurrentModalLease('modal-package', packageReviewModalSessionId)) return;
  const operation = {
    accountEpoch: accountWorkspaceEpoch,
    projectId: state.selectedProjectId,
    selectionEpoch: projectSelectionEpoch,
    requestId: packageReviewRequestId,
    sessionId: packageReviewModalSessionId,
  };
  const isCurrent = () => accountWorkspaceEpoch === operation.accountEpoch && accountStatus.canUseWorkspace === true &&
    state.selectedProjectId === operation.projectId && projectSelectionEpoch === operation.selectionEpoch &&
    packageReviewModalProjectId === operation.projectId && packageReviewRequestId === operation.requestId &&
    packageReviewModalRequestId === operation.requestId && packageReviewModalSessionId === operation.sessionId &&
    isCurrentModalLease('modal-package', operation.sessionId) && !modal.classList.contains('hidden');
  const button = $('#btn-change-dest');
  const focusAnchor = $('#btn-back-package');
  const restoreButtonFocus = document.activeElement === button;
  if (restoreButtonFocus) focusAnchor?.focus?.({ preventScroll: true });
  if (!acquirePackageDestinationPicker(operation)) return;
  try {
    const folder = await window.crate.selectOutputFolder();
    if (packageDestinationPicker !== operation || !isCurrent()) return;
    if (typeof folder === 'string' && folder) {
      state.packageOutputPath = folder;
      $('#modal-dest-path').textContent = getPackageDestinationLabel(folder);
    }
  } catch (error) {
    if (packageDestinationPicker === operation && isCurrent()) showToast('The folder picker could not open. Try again.');
  } finally {
    if (packageDestinationPicker === operation) {
      releasePackageDestinationPicker(operation);
      if (restoreButtonFocus && isCurrent() && document.activeElement === focusAnchor) button?.focus?.({ preventScroll: true });
    }
  }
}

function getPackageOutputLayoutMode(settings = state.settings) {
  if (
    settings &&
    Object.prototype.hasOwnProperty.call(settings, 'packageOutputLayoutMode')
  ) {
    return settings.packageOutputLayoutMode === PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
      ? PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
      : PACKAGE_OUTPUT_LAYOUT_MODES.FLAT;
  }
  return PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION;
}

function syncPackageOutputLayoutControls(layoutMode = getPackageOutputLayoutMode(), { updateReview = true } = {}) {
  const organized = layoutMode === PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION;
  const settingsToggle = $('#toggle-package-folders');
  const reviewToggle = $('#toggle-package-review-folders');
  const reviewStatus = $('#package-review-organization-status');
  if (settingsToggle) settingsToggle.checked = organized;
  if (updateReview && reviewToggle) reviewToggle.checked = organized;
  if (updateReview && reviewStatus) reviewStatus.textContent = organized ? 'Folders by file type' : 'Keep files together';
}

async function updatePackageOutputLayoutMode(organized, { refreshReview = false } = {}) {
  const reviewSessionId = packageReviewModalSessionId;
  const reviewProjectId = state.selectedProjectId;
  const reviewSelectionEpoch = projectSelectionEpoch;
  const canRefreshReview = () => refreshReview &&
    reviewSessionId === packageReviewModalSessionId &&
    reviewProjectId === state.selectedProjectId &&
    reviewSelectionEpoch === projectSelectionEpoch &&
    (!reviewSessionId || isCurrentModalLease('modal-package', reviewSessionId));
  const previousMode = getPackageOutputLayoutMode();
  const nextMode = organized ? PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION : PACKAGE_OUTPUT_LAYOUT_MODES.FLAT;
  const controls = [$('#toggle-package-folders'), $('#toggle-package-review-folders')].filter(Boolean);
  const confirmButton = $('#btn-confirm-package');
  const modal = $('#modal-package');
  const focusedControl = document.activeElement;
  if (reviewSessionId && canRefreshReview() && !packageReviewConfirmationInFlight &&
      modal && !modal.classList.contains('hidden') &&
      (focusedControl === $('#toggle-package-review-folders') || focusedControl === confirmButton)) {
    // Disabling Chromium's focused input blurs to BODY, outside the dialog's
    // key handler. Keep pending-refresh Escape reachable without scrolling.
    const returnControl = $('#btn-back-package');
    if (returnControl && !returnControl.disabled) returnControl.focus({ preventScroll: true });
  }
  controls.forEach(control => { control.disabled = true; });
  if (refreshReview) {
    state.packageReviewToken = null;
    if (confirmButton) confirmButton.disabled = true;
  }
  try {
    const updatedSettings = await window.crate.updateSetting('packageOutputLayoutMode', nextMode);
    state.settings = updatedSettings && typeof updatedSettings === 'object'
      ? updatedSettings
      : { ...state.settings, packageOutputLayoutMode: nextMode };
    const savedMode = getPackageOutputLayoutMode();
    // Do not relabel the authoritative plan of a review opened after this save began.
    syncPackageOutputLayoutControls(savedMode, { updateReview: !refreshReview || canRefreshReview() });
    if (savedMode !== nextMode) throw new Error('Package organization preference was not saved');
    if (canRefreshReview()) {
      await showPackageModal({
        successMessage: PACKAGE_LAYOUT_CHANGED_MESSAGE,
        runPreScan: false,
        outputPath: state.packageOutputPath || undefined,
      });
    }
  } catch (error) {
    logRendererError('Package organization update failed', error);
    state.settings.packageOutputLayoutMode = previousMode;
    syncPackageOutputLayoutControls(previousMode, { updateReview: !refreshReview || canRefreshReview() });
    if (canRefreshReview()) {
      await showPackageModal({ message: PACKAGE_REVIEW_RECOVERY_MESSAGE, runPreScan: false });
    }
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
}

async function updatePackagePortablePictures(enabled) {
  const refreshReview = true;
  const reviewSessionId = packageReviewModalSessionId;
  const reviewProjectId = state.selectedProjectId;
  const reviewSelectionEpoch = projectSelectionEpoch;
  const canRefreshReview = () => refreshReview &&
    reviewSessionId === packageReviewModalSessionId &&
    reviewProjectId === state.selectedProjectId &&
    reviewSelectionEpoch === projectSelectionEpoch &&
    (!reviewSessionId || isCurrentModalLease('modal-package', reviewSessionId));
  const previousMode = (state.settings.packagePortablePictures === true);
  const nextMode = enabled === true;
  const controls = [$('#toggle-package-portable-pictures')].filter(Boolean);
  const confirmButton = $('#btn-confirm-package');
  const modal = $('#modal-package');
  const focusedControl = document.activeElement;
  if (reviewSessionId && canRefreshReview() && !packageReviewConfirmationInFlight &&
      modal && !modal.classList.contains('hidden') &&
      (focusedControl === $('#toggle-package-portable-pictures') || focusedControl === confirmButton)) {
    // Disabling Chromium's focused input blurs to BODY, outside the dialog's
    // key handler. Keep pending-refresh Escape reachable without scrolling.
    const returnControl = $('#btn-back-package');
    if (returnControl && !returnControl.disabled) returnControl.focus({ preventScroll: true });
  }
  controls.forEach(control => { control.disabled = true; });
  if (refreshReview) {
    state.packageReviewToken = null;
    if (confirmButton) confirmButton.disabled = true;
  }
  try {
    const updatedSettings = await window.crate.updateSetting('packagePortablePictures', nextMode);
    state.settings = updatedSettings && typeof updatedSettings === 'object'
      ? updatedSettings
      : { ...state.settings, packagePortablePictures: nextMode };
    const savedMode = (state.settings.packagePortablePictures === true);
    // Do not relabel the authoritative plan of a review opened after this save began.
    if (canRefreshReview()) $('#toggle-package-portable-pictures').checked = savedMode;
    if (savedMode !== nextMode) throw new Error('Picture option preference was not saved');
    if (canRefreshReview()) {
      await showPackageModal({
        successMessage: 'Picture option updated.',
        runPreScan: false,
        outputPath: state.packageOutputPath || undefined,
      });
    }
  } catch (error) {
    logRendererError('Picture option update failed', error);
    state.settings.packagePortablePictures = previousMode;
    if (canRefreshReview()) $('#toggle-package-portable-pictures').checked = previousMode;
    if (canRefreshReview()) {
      await showPackageModal({ message: PACKAGE_REVIEW_RECOVERY_MESSAGE, runPreScan: false });
    }
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
}

function renderPackageReviewContents() {
  const contents = packageReviewContents;
  const fileList = $('#modal-file-list');
  const region = $('#package-review-contents');
  if (!contents || !fileList) return;
  contents.endScrollTop = null;
  fileList.innerHTML = '';
  fileList.classList.toggle('is-expanded', contents.expanded);
  const figmaContext = projectHasFigmaContext(contents.project);
  const count = contents.expanded ? contents.files.length : Math.min(8, contents.files.length);
  function appendCard(file, index) {
    const item = document.createElement('div');
    item.className = 'modal-file-item package-review-file-card';
    item.setAttribute('role', 'listitem');
    item.appendChild(createFileVisual(contents.project.id, file, { loadVisual: index < 8 }));
    const name = document.createElement('div');
    name.className = 'modal-file-name';
    name.textContent = file.name || 'Unavailable file';
    name.title = name.textContent;
    item.appendChild(name);
    appendAppOriginLabel(item, file, contents.project, { figmaContext });
    if (typeof file.packageFolder === 'string' && file.packageFolder) {
      const destination = document.createElement('div');
      destination.className = 'package-review-file-destination';
      destination.textContent = file.packageFolder === 'Package root'
        ? 'Package root' : `${file.packageFolder} folder`;
      item.appendChild(destination);
    }
    fileList.appendChild(item);
  }

  // Keep the complete semantic list, including wrapped names, but let the
  // user scroll or close Review between groups. Each render owns its cursor.
  const batchSize = 512;
  let index = 0;
  function appendBatch() {
    if (contents !== packageReviewContents || contents.pendingBatch !== appendBatch) return;
    const end = Math.min(index + batchSize, count);
    for (; index < end; index++) appendCard(contents.files[index], index);
    if (index === count) {
      contents.pendingBatch = null;
      fileList.setAttribute('aria-busy', 'false');
      if (contents.endScrollTop !== null && region === document.activeElement &&
          region.scrollTop === contents.endScrollTop) {
        region.scrollTop = region.scrollHeight;
      }
      contents.endScrollTop = null;
    } else if (window.scheduler?.postTask) {
      window.scheduler.postTask(appendBatch);
    } else {
      setTimeout(appendBatch, 0);
    }
  }
  contents.pendingBatch = appendBatch;
  if (count > batchSize) fileList.setAttribute('aria-busy', 'true');
  appendBatch();
  const toggle = $('#btn-toggle-package-contents');
  if (toggle) {
    toggle.classList.toggle('hidden', contents.files.length <= 8);
    toggle.textContent = contents.expanded
      ? 'Show fewer'
      : contents.inventoryUnavailable ? 'Show all files' : `+${contents.files.length - 8} more — Show all files`;
    toggle.setAttribute('aria-expanded', String(contents.expanded));
  }
  if (region) region.scrollTop = 0;
}

function togglePackageReviewContents() {
  const contents = packageReviewContents;
  if (!contents || packageReviewConfirmationInFlight ||
      contents.project.id !== state.selectedProjectId ||
      packageReviewModalSelectionEpoch !== projectSelectionEpoch ||
      !isCurrentModalLease('modal-package', contents.lease.sessionId) ||
      $('#modal-package')?.classList.contains('hidden')) return;
  contents.expanded = !contents.expanded;
  renderPackageReviewContents();
  // One focusable scroll region exposes the semantic list without hundreds of tab stops.
  const focusTarget = contents.expanded ? $('#package-review-contents') : $('#btn-toggle-package-contents');
  focusTarget?.focus?.({ preventScroll: true });
}

// Proactive choices consume backend admission evidence; the renderer never infers pairs.
let workingFileChoiceOwner = null;
function getWorkingFileVerificationGuidance(reason, project) {
  switch (reason) {
    case 'indesign-save-required': return {
      text: project.status === 'watching'
        ? 'Save in InDesign and keep the document open.'
        : 'Resume Watch; save in InDesign and keep the document open.',
      action: null,
    };
    case 'indesign-live-unbound': return {
      text: 'Saved file identity unverified. Save and close in InDesign, then verify.',
      action: 'Verify saved file',
    };
    case 'indesign-access-denied': return {
      text: 'InDesign access denied. Check System Settings → Privacy & Security → Automation.',
      action: 'Check again',
    };
    case 'indesign-query-failed': return {
      text: 'InDesign status unavailable. Check the app, then retry.',
      action: 'Check again',
    };
    case 'indesign-saved-file-unverified': return {
      text: 'Saved file or links unverified. Check availability, then retry.',
      action: 'Verify saved file',
    };
    case 'working-file-save-required': return {
      text: project.status === 'watching' ? 'Save in the app and keep the file open.'
        : 'Resume Watch; save in the app and keep the file open.', action: null,
    };
    case 'working-source-evidence-retained': return { text: 'Verification evidence needs review. If this file is no longer needed, use Exclude in the file list. Its evidence stays saved. Packaging stays blocked if another working file needs it. Contact Crate support to use this file again.', action: null };
    case 'working-source-recovery-unsupported': return { text: 'Retained source evidence cannot be resolved by Retry. Contact Crate support before packaging. The evidence is preserved.', action: null };
    case 'working-source-recovery-identity-changed': return { text: 'This source changed after recovery began. Do not replace or remove its retained evidence. Contact Crate support to review the original source.', action: null };
    case 'working-file-source-changed': return { text: 'File changed. Verify again.', action: 'Retry verification' };
    case 'working-file-verification-timed-out': return { text: 'Verification timed out. Try again.', action: 'Retry verification' };
    case 'working-file-source-unavailable': return { text: 'Crate can’t find or read this file. Check that it’s available, then try again.', action: 'Retry verification' };
    case 'working-file-verification-failed': return { text: 'Verification couldn’t finish. Try again.', action: 'Retry verification' };
    // Format findings describe some records only and may persist across Retry.
    case 'working-file-link-records-unrecognized': return { text: 'Some link records in this file weren’t recognized, so its links can’t be verified. Packaging stays blocked.', action: 'Retry verification' };
    case 'working-file-link-records-unreadable': return { text: 'Some link records in this file couldn’t be read completely, so its links can’t be verified. Packaging stays blocked.', action: 'Retry verification' };
    case 'working-file-link-coverage-limit': return { text: 'This file reached a verification limit, so its links can’t be fully verified. Packaging stays blocked.', action: 'Retry verification' };
    case 'working-file-dependencies-unverified': return { text: 'Linked assets unverified. Check availability, then retry.', action: 'Retry verification' };
    case 'working-file-verification-pending': return { text: 'Verification pending. Wait or retry.', action: 'Retry verification' };
    default: return { text: 'Saved file and links unverified. Check availability, then retry.', action: 'Retry verification' };
  }
}

function getWorkingFileChoiceForSource(project, file, lookup = {}) {
  const workspace = state.assetWorkspace;
  const identity = getFileVisualIdentity(file);
  if (!project || workspace?.projectId !== project.id || !identity ||
      (!isWorkingSourcePresentation(file) && file.protectedSource !== true && file.projectRole !== 'source') ||
      workspace.workingFileChoices?.version !== 1 || !Array.isArray(workspace.workingFileChoices.choices)) return null;
  lookup.choices ??= firstIndex(workspace.workingFileChoices.choices, entry => entry.source?.visualIdentity);
  return lookup.choices.get(identity) || null;
}

function orderWorkingSourcePresentation(project, files) {
  const workspace = state.assetWorkspace;
  const priority = workspace?.projectId === project.id && Array.isArray(workspace.workingSourceDisplayOrder)
    ? workspace.workingSourceDisplayOrder : [];
  const positions = new Map(priority.map((identity, index) => [identity, index]));
  const rank = file => file.sourceSelection === 'excluded' ? 2 : file.sourceSelection === 'invalid' ? 1 : 0;
  return [...files].sort((a, b) => rank(a) - rank(b) ||
    (positions.get(getFileVisualIdentity(a)) ?? priority.length) - (positions.get(getFileVisualIdentity(b)) ?? priority.length));
}

// Picker labels are bounded basenames. Keep the distinguishing suffix of a
// normal filesystem filename without broadening generic diagnostic text.
function sanitizeWorkingFileChoiceName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || /[\\/\u0000-\u001f\u007f]/.test(name) || /^[a-z][a-z0-9+.-]*:/i.test(name)) return null;
  return Array.from(name).slice(0, 255).join('');
}

let workingFileChoiceDescriptionSequence = 0;
function createWorkingFileChoiceCard(project, entry) {
  const card = document.createElement('div'); card.className = 'working-file-choice';
  card.dataset.choiceId = entry.id; card.setAttribute('aria-busy', String(!!workingFileChoiceOwner));
  const sourceName = sanitizeWorkingFileChoiceName(entry.source?.name) || 'New working file';
  const predecessors = Array.isArray(entry.predecessors) ? entry.predecessors : [];
  const uniqueNames = uniqueIndex(predecessors, prior => prior.name);
  const sameName = prior => sanitizeWorkingFileChoiceName(prior.name) === sourceName;
  const name = sourceName + (predecessors.some(sameName) && entry.source?.folder ? ` · ${sanitizeRendererSourceName(entry.source.folder)}` : '');
  const nameForPrior = prior => (sanitizeWorkingFileChoiceName(prior.name) || 'Working file') +
    (sameName(prior) && prior.folder ? ` · ${sanitizeRendererSourceName(prior.folder)}` : '');
  const priorName = predecessors.length === 1 ? nameForPrior(predecessors[0]) : null;
  const question = document.createElement('h3'); question.className = 'working-file-choice-question'; question.tabIndex = -1;
  question.textContent = priorName ? `Replace ${priorName} with ${name}, or keep both?`
    : predecessors.length ? `${name} was added. Replace one working file, or keep all?` : `Keep ${name} with your working files?`;
  card.appendChild(question);
  const help = document.createElement('p'); help.className = 'working-source-detail';
  help.id = `working-choice-help-${++workingFileChoiceDescriptionSequence}`;
  const guidance = getWorkingFileVerificationGuidance(entry.reason, project);
  help.textContent = guidance.text;
  if (entry.ready && entry.replaceBlocked) help.textContent = 'Keep both is available. Replace and packaging remain blocked by retained source evidence.';
  if (!entry.ready || entry.replaceBlocked) card.appendChild(help);
  const actions = document.createElement('div');
  actions.className = `working-file-choice-actions${predecessors.length > 1 ? ' is-ambiguous' : ''}`;
  actions.setAttribute('role', 'group'); actions.setAttribute('aria-label', `Working-file decision for ${name}`);
  const disabled = !entry.ready || !!workingFileChoiceOwner || typeof window.crate?.resolveWorkingFileChoice !== 'function';
  const addAction = (label, detail, choice, prior = null) => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'working-source-action working-file-choice-action';
    button.dataset.choice = choice; if (prior) button.dataset.predecessorIdentity = prior.visualIdentity;
    button.textContent = label; button.disabled = disabled || (choice === 'replace' && entry.replaceBlocked === true); if (!entry.ready || entry.replaceBlocked) button.setAttribute('aria-describedby', help.id);
    const duplicateName = prior && uniqueNames.get(prior.name) === null;
    const folder = duplicateName && prior.folder ? sanitizeRendererSourceName(prior.folder) : '';
    button.setAttribute('aria-label', label + (folder ? ` · ${folder}` : ''));
    if (folder) {
      const sub = document.createElement('span'); sub.className = 'working-file-choice-detail'; sub.textContent = folder;
      button.appendChild(sub);
    }
    button.addEventListener('click', event => { event.stopPropagation(); void submitWorkingFileChoice(project.id, entry, choice, prior?.visualIdentity || null); });
    actions.appendChild(button);
  };
  for (const prior of predecessors) {
    const priorLabel = nameForPrior(prior);
    addAction(`Replace ${priorLabel} with ${name}`, `Excludes ${priorLabel} as a working file`, 'replace', prior);
  }
  addAction(priorName ? `Keep ${priorName} and ${name}` : predecessors.length ? 'Keep all files' : `Keep ${name}`,
    'No selections change', 'keep-both');
  card.appendChild(actions);
  if (!entry.ready && guidance.action) {
    const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'working-source-action working-file-choice-retry'; retry.textContent = guidance.action;
    retry.dataset.choice = 'retry'; retry.disabled = !!workingFileChoiceOwner || typeof window.crate?.resolveWorkingFileChoice !== 'function';
    retry.setAttribute('aria-describedby', help.id);
    retry.addEventListener('click', () => { void submitWorkingFileChoice(project.id, entry, 'retry', null); }); card.appendChild(retry);
  }
  if (workingFileChoiceOwner) {
    const status = document.createElement('p'); status.className = 'working-choice-status'; status.setAttribute('role', 'status');
    status.textContent = 'Verifying your choice…'; card.appendChild(status);
  }
  return card;
}

function renderWorkingFileChoices(project, workspace, { restoreFocus = true } = {}) {
  const region = $('#working-file-choices');
  if (!region) return;
  const contract = workspace?.projectId === project.id && workspace?.workingFileChoices;
  const choices = contract?.version === 1 && Array.isArray(contract.choices) ? contract.choices : [];
  const signature = JSON.stringify([project.id, project.status, accountWorkspaceEpoch, projectSelectionEpoch, choices, contract?.limited, contract?.blocked, contract?.recoveryRevision, !!workingFileChoiceOwner]);
  if (region.dataset.choiceSignature === signature) return;
  const focusedElement = document.activeElement;
  const focusedCard = focusedElement?.closest?.('.working-file-choice');
  const focusedRow = focusedCard?.closest?.('[data-render-key]');
  const focusedList = ['project-file-list', 'working-assets-list'].map(id => $(`#${id}`)).find(list => list?.contains(document.activeElement));
  const focusId = focusedCard?.dataset.choiceId;
  const hadFocus = region.contains(document.activeElement);
  region.dataset.choiceSignature = signature; region.replaceChildren();
  const inline = new Set((workspace?.files || []).filter(file => file.protectedSource === true || file.projectRole === 'source').map(getFileVisualIdentity).filter(Boolean));
  const unplaced = choices.filter(entry => !inline.has(entry.source?.visualIdentity));
  region.classList.toggle('hidden', !unplaced.length && !contract?.limited && !contract?.recoveryRequired && !(contract?.blocked && !choices.length));
  if (contract?.limited) {
    const limit = document.createElement('p'); limit.textContent = `${contract.remaining} working files need a decision.`; region.appendChild(limit);
  }
  if (contract?.recoveryRequired) {
    const help = document.createElement('p'); help.textContent = 'Decisions unavailable. Recover decisions to package.';
    const recover = document.createElement('button'); recover.type = 'button'; recover.textContent = 'Recover decisions';
    recover.disabled = !!workingFileChoiceOwner || typeof window.crate?.resolveWorkingFileChoice !== 'function';
    recover.addEventListener('click', () => { void submitWorkingFileChoice(project.id, {id:'recovery',revision:contract.recoveryRevision}, 'recover', null); });
    region.appendChild(help); region.appendChild(recover);
  } else if (contract?.blocked && !choices.length) {
    const help = document.createElement('p'); help.textContent = 'Working-file decisions unavailable. Packaging blocked.'; region.appendChild(help);
  }
  let heading = null;
  if (unplaced.length) {
    heading = document.createElement('h2'); heading.tabIndex = -1; heading.textContent = unplaced.length === 1 ? 'New working file' : `${unplaced.length} new working files`; region.appendChild(heading);
    const status = document.createElement('p'); status.className = 'working-choice-status'; status.setAttribute('role','status'); status.textContent = workingFileChoiceOwner ? 'Verifying your choice…' : ''; region.appendChild(status);
    for (const entry of unplaced) region.appendChild(createWorkingFileChoiceCard(project, entry));
  }
  const bySource = firstIndex(choices, item => item.source?.visualIdentity);
  for (const id of ['project-file-list', 'working-assets-list']) for (const row of $(`#${id}`)?.children || []) {
    const identity = row.dataset.workingSourceIdentity;
    if (!identity) continue;
    const entry = bySource.get(identity);
    const old = row.querySelector('.working-file-choice');
    if (entry) {
      const card = createWorkingFileChoiceCard(project, entry);
      if (old) row.replaceChild(card, old); else row.appendChild(card);
    } else if (old) row.removeChild(old);
  }
  if (hadFocus) (heading || $('#project-file-heading') || $('#btn-review-assets'))?.focus?.();
  else if (restoreFocus && focusedList && focusId && focusedRow?.isConnected &&
      focusedRow.parentElement === focusedList && !focusedRow.closest('.hidden') && !focusedRow.closest('.filtered-out') &&
      (document.activeElement === focusedElement || document.activeElement === document.body)) {
    // Busy rendering replaces the card, not its mounted row. Use that exact
    // row even when source/choice identities are duplicated on this surface.
    const card = focusedRow.querySelector('.working-file-choice');
    if (card?.dataset.choiceId === focusId) card.querySelector('.working-file-choice-question')?.focus?.({preventScroll:true});
  }
}

async function submitWorkingFileChoice(projectId, entry, choice, predecessorIdentity) {
  const project = state.projects.find(item => item.id === projectId);
  const contract = state.assetWorkspace?.projectId === projectId ? state.assetWorkspace.workingFileChoices : null;
  const currentEntry = state.assetWorkspace?.projectId === projectId && state.assetWorkspace.workingFileChoices?.choices?.find(item => item.id === entry.id && item.revision === entry.revision);
  if (!project || state.selectedProjectId !== projectId || !accountStatus.canUseWorkspace || workingFileChoiceOwner || activeModalLease ||
      (choice === 'recover' ? !contract?.recoveryRequired || entry.revision !== contract.recoveryRevision
        : !currentEntry || (choice !== 'retry' && !currentEntry.ready)) || typeof window.crate?.resolveWorkingFileChoice !== 'function' ||
      (choice === 'replace' && (currentEntry.replaceBlocked === true || !currentEntry.predecessors.some(item => item.visualIdentity === predecessorIdentity))) ||
      !['keep-both', 'replace', 'retry', 'recover'].includes(choice)) return false;
  const owner = { choiceId: entry.id, account: accountWorkspaceEpoch, selection: projectSelectionEpoch, tab: tabNavigationEpoch };
  const current = () => owner.account === accountWorkspaceEpoch && owner.selection === projectSelectionEpoch &&
    owner.tab === tabNavigationEpoch && state.selectedProjectId === projectId && accountStatus.canUseWorkspace;
  workingFileChoiceOwner = owner;
  state.packageReviewToken = null; packageReviewRequestId += 1;
  const packageButton = $('#btn-confirm-package'); if (packageButton) packageButton.disabled = true;
  renderWorkingFileChoices(project, state.assetWorkspace);
  try {
    const result = await window.crate.resolveWorkingFileChoice(projectId, { id: entry.id, revision: entry.revision, choice,
      predecessorIdentity: choice === 'replace' ? predecessorIdentity : null });
    if (!current()) return false;
    showToast(result?.success ? (choice === 'retry' ? 'Saved file verified. Choose what to keep.' : choice === 'recover' ? 'Review the recovered working-file decisions.' : 'Working-file choice saved.')
      : result?.error === 'working_file_saved_observation_required' ? 'Save in the app and resume watching to obtain a fresh saved-file observation.'
        // A finished Retry that is still unverified reports its reason on the card.
        : choice === 'retry' && result?.error === 'continuation_verification_required' ? 'Not verified yet. See the details on the working file.'
        : 'The files changed or could not be verified. Review the current files before choosing again.');
    return result?.success === true;
  } catch (_) { if (current()) showToast('The choice could not be saved. Review the current files and try again.'); return false; }
  finally {
    if (workingFileChoiceOwner === owner) {
      workingFileChoiceOwner = null;
      // Completion from a retired tab cannot report a result, but its busy
      // controls may be visible again. Refresh only the current view, retaining
      // account/selection ownership and retiring this read if a new choice starts.
      const reconciliationTab = tabNavigationEpoch;
      const reconcileCurrent = () => owner.account === accountWorkspaceEpoch &&
        owner.selection === projectSelectionEpoch && state.selectedProjectId === projectId &&
        accountStatus.canUseWorkspace && reconciliationTab === tabNavigationEpoch &&
        !workingFileChoiceOwner && isTabActive('current-project');
      if (reconcileCurrent()) {
        await renderFiles({ isCurrent: reconcileCurrent });
      }
    }
  }
}

// Save As pair-choice-v1 with explicit backend admission/selection eligibility.
// Never infer pairs or admission from names, paths, or missing projection fields.
let continuationChoiceOwner = null;
let continuationChoicePresentation = null;
function isSourceContinuationCandidate(pair) {
  return !!pair && typeof pair.pairIdentity === 'string' && /^[a-f0-9]{64}$/.test(pair.pairIdentity) &&
    typeof pair.evidenceIdentity === 'string' && /^[a-f0-9]{64}$/.test(pair.evidenceIdentity) && Number.isSafeInteger(pair.revision) && pair.revision >= 0 &&
    [pair.predecessor, pair.successor].every(source => source && typeof source.visualIdentity === 'string' && source.visualIdentity &&
      Number.isSafeInteger(source.selectionRevision) && source.selectionRevision >= 0 &&
      ['selected', 'excluded'].includes(source.selectionState)) &&
    pair.predecessor.admissionState === 'accepted' &&
    ((pair.successor.admissionState === 'accepted' && pair.replaceRequires === null) ||
      (pair.successor.admissionState === 'pending' && pair.replaceRequires === 'successor-admission'));
}

function continuationNeedsIdentityRefresh(pair) {
  // Unknown identity requirements also stay blocked until a fresh projection.
  return pair.resolutionRequires != null || pair.identityStatus != null;
}

function getContinuationCandidates(review) {
  const contract = review?.sourceContinuation;
  if (contract?.version !== 1 || contract.capability !== 'pair-choice-v1' || !Array.isArray(contract.candidates)) return [];
  return contract.candidates.filter(isSourceContinuationCandidate);
}

function continuationErrorMessage(error) {
  if (error === 'continuation_stale' || error === 'continuation_not_found') return 'These files changed. Review the current pair before choosing again.';
  if (error === 'continuation_admission_required') return 'File not added. Review it in Project Workspace before choosing Replace.';
  if (error === 'continuation_verification_required') return 'Crate needs to verify the saved files and their links before replacing a working file.';
  return 'Crate could not confirm that choice. Review the current files before choosing again.';
}

async function chooseSourceContinuation(project, pair, choice, lease) {
  if (!['replace', 'keep-both', 'not-related'].includes(choice) ||
      !isSourceContinuationCandidate(pair) || continuationNeedsIdentityRefresh(pair) ||
      continuationChoicePresentation?.lease !== lease.sessionId ||
      continuationChoicePresentation.request !== packageReviewRequestId ||
      continuationChoicePresentation.account !== accountWorkspaceEpoch ||
      continuationChoicePresentation.selection !== projectSelectionEpoch ||
      continuationChoicePresentation.workspace !== assetWorkspaceRequestGeneration ||
      !continuationChoicePresentation.candidates.includes(pair) ||
      (choice === 'replace' && pair.replaceRequires !== null) ||
      typeof window.crate?.resolveWorkingSourceContinuation !== 'function' || continuationChoiceOwner || workingSourceRecoveryOwner ||
      state.selectedProjectId !== project.id || !isCurrentModalLease('modal-package', lease.sessionId) ||
      $('#modal-package')?.classList.contains('hidden') || packageReviewConfirmationInFlight || !accountStatus.canUseWorkspace) return false;
  const owner = { account: accountWorkspaceEpoch, selection: projectSelectionEpoch, request: packageReviewRequestId,
    workspace: assetWorkspaceRequestGeneration, lease: lease.sessionId, presentation: continuationChoicePresentation };
  const current = () => owner.account === accountWorkspaceEpoch && owner.selection === projectSelectionEpoch &&
    owner.workspace === assetWorkspaceRequestGeneration && owner.presentation === continuationChoicePresentation &&
    owner.request === packageReviewRequestId && state.selectedProjectId === project.id && accountStatus.canUseWorkspace &&
    isCurrentModalLease('modal-package', owner.lease) && !$('#modal-package')?.classList.contains('hidden');
  continuationChoiceOwner = owner;
  state.packageReviewToken = null;
  const choiceButtons = Array.from(document.querySelectorAll('.continuation-choice'));
  if (choiceButtons.includes(document.activeElement)) {
    const backButton = $('#btn-back-package');
    if (backButton && !backButton.disabled) backButton.focus({ preventScroll: true });
  }
  $('#btn-confirm-package').disabled = true;
  for (const button of choiceButtons) button.disabled = true;
  const status = $('#source-continuation-status');
  if (status) status.textContent = 'Applying your choice…';
  try {
    let result = null;
    try {
      result = await window.crate.resolveWorkingSourceContinuation(project.id, {
        pairIdentity: pair.pairIdentity, evidenceIdentity: pair.evidenceIdentity, expectedRevision: pair.revision,
        predecessorSelectionRevision: pair.predecessor.selectionRevision, successorSelectionRevision: pair.successor.selectionRevision, choice,
      });
    } catch (_) {
      // A lost reply does not prove the decision failed to commit. Refresh the
      // current workspace before preparing again, without replaying the choice.
    }
    if (!current()) return false;
    // Contract v1 requires fresh workspace facts before preparing a new review.
    // This response may omit semanticCounts even after a successful commit.
    const refreshed = await renderFiles({ isCurrent: current });
    if (!current()) return false;
    if (!isAuthoritativeWorkspaceRefresh(refreshed, project.id)) {
      if (status) status.textContent = 'Crate could not refresh the current files. Close Package Review and refresh the project before packaging.';
      // Retire detached callbacks as well as the disabled visible controls.
      continuationChoicePresentation = null;
      return false;
    }
    continuationChoiceOwner = null;
    const succeeded = result?.success === true && result.projectId === project.id;
    const message = succeeded ? 'Choice saved. Review the updated package.' : continuationErrorMessage(result?.error);
    await showPackageModal({ runPreScan: false, message });
    return succeeded;
  } catch (_) {
    if (current()) {
      continuationChoiceOwner = null;
      continuationChoicePresentation = null;
      if (status) status.textContent = 'Crate could not refresh the current files. Close Package Review and refresh the project before packaging.';
    }
    return false;
  } finally {
    if (continuationChoiceOwner === owner) {
      continuationChoiceOwner = null;
      const presentation = continuationChoicePresentation;
      if (presentation && presentation !== owner.presentation &&
          presentation.account === accountWorkspaceEpoch && presentation.selection === projectSelectionEpoch &&
          presentation.workspace === assetWorkspaceRequestGeneration && presentation.request === packageReviewRequestId &&
          state.selectedProjectId === project.id && accountStatus.canUseWorkspace &&
          isCurrentModalLease('modal-package', presentation.lease) && !$('#modal-package')?.classList.contains('hidden')) {
        // A fresh projection may have arrived while this request was pending.
        // Restore only its controls; never replay or apply the obsolete result.
        renderSourceContinuationChoices(project, presentation.review, presentation.modalLease);
      }
    }
  }
}

function renderSourceContinuationChoices(project, review, lease) {
  const region = $('#source-continuation-choices');
  if (!region) return;
  region.replaceChildren();
  if (continuationChoiceOwner && (continuationChoiceOwner.lease !== lease.sessionId || continuationChoiceOwner.request !== packageReviewRequestId)) continuationChoiceOwner = null;
  const candidates = getContinuationCandidates(review);
  continuationChoicePresentation = { lease: lease.sessionId, request: packageReviewRequestId, candidates,
    account: accountWorkspaceEpoch, selection: projectSelectionEpoch, workspace: assetWorkspaceRequestGeneration,
    review, modalLease: lease };
  const outstanding = review?.workingFileChoices?.version === 1 ? review.workingFileChoices.choices || [] : [];
  const choiceHold = review?.workingFileChoices?.blocked === true || review?.error === 'working_file_choice_required' || outstanding.length > 0;
  region.classList.toggle('hidden', candidates.length === 0 && !choiceHold);
  if (choiceHold) {
    const pending = document.createElement('p');
    pending.textContent = 'Packaging blocked. Review working-file decisions in Project Workspace.';
    region.appendChild(pending);
  }
  if (!candidates.length) return;
  const heading = document.createElement('h3');
  heading.textContent = 'Choose which working files to include';
  region.appendChild(heading);
  for (const pair of candidates) {
    const card = document.createElement('div');
    card.className = 'continuation-pair';
    const description = document.createElement('p');
    const older = sanitizeRendererSourceName(pair.predecessor.name) || 'Earlier working file';
    const newer = sanitizeRendererSourceName(pair.successor.name) || 'Later working file';
    description.textContent = `Does “${newer}” replace “${older}”?`;
    card.appendChild(description);
    const identityHold = continuationNeedsIdentityRefresh(pair);
    if (identityHold) {
      const identity = document.createElement('p');
      identity.className = 'working-source-detail';
      identity.textContent = pair.identityStatus === 'changed'
        ? 'File identity changed. Refresh the project to verify this pair.'
        : 'File identity unverified. Refresh the project to verify this pair.';
      card.appendChild(identity);
    } else if (pair.successor.admissionState === 'pending') {
      const admission = document.createElement('p');
      admission.className = 'working-source-detail';
      admission.textContent = `“${newer}” is not in this project. Review it in Project Workspace. Keep both / Not related won’t add it.`;
      card.appendChild(admission);
    } else if (pair.successor.selectionState === 'excluded') {
      const selection = document.createElement('p');
      selection.className = 'working-source-detail';
      selection.textContent = `“${newer}” is excluded. Replace selects it after verification; other choices keep it excluded.`;
      card.appendChild(selection);
    }
    if (pair.retainsPredecessorAsDependency) {
      const dependency = document.createElement('p');
      dependency.className = 'working-source-detail';
      dependency.textContent = `“${older}” remains a required asset.`;
      card.appendChild(dependency);
    }
    const actions = document.createElement('div');
    actions.className = 'continuation-actions';
    for (const [choice, label] of [['replace', 'Replace'], ['keep-both', 'Keep both'], ['not-related', 'Not related']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'working-source-action continuation-choice';
      button.textContent = label;
      button.disabled = identityHold || typeof window.crate?.resolveWorkingSourceContinuation !== 'function' || !!continuationChoiceOwner ||
        (choice === 'replace' && pair.replaceRequires !== null);
      button.setAttribute('aria-label', `${label}: ${older} and ${newer}`);
      button.addEventListener('click', () => { void chooseSourceContinuation(project, pair, choice, lease); });
      actions.appendChild(button);
    }
    card.appendChild(actions);
    region.appendChild(card);
  }
  const status = document.createElement('p');
  status.id = 'source-continuation-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = typeof window.crate?.resolveWorkingSourceContinuation === 'function' ? '' : 'These choices are currently unavailable. Return to your files and refresh the project.';
  region.appendChild(status);
}

// Package Review: Fonts. Main owns every decision; this only presents rows and
// sends one font's action at a time. There is no select-all for fonts.
const FONT_ORIGIN_LABELS = {
  installed: 'Installed on this Mac',
  'added-file': 'Font file you added',
  'project-file': 'Added to the project',
  found: 'Found while watching',
};
const FONT_STATUS_LABELS = {
  included: 'Included',
  'needs-confirmation': 'Needs your confirmation',
  'not-included': 'Not included',
  excluded: 'Can\'t be included',
  unavailable: 'Unavailable',
};
const FONT_ACTION_ERRORS = {
  font_registry_unavailable: 'Crate couldn\'t check installed fonts. Try again.',
  font_changed: 'This font file changed. Review it again.',
  font_not_eligible: 'This font can\'t be included.',
  font_choice_expired: 'That choice expired. Add the font again.',
  font_limit_reached: 'Too many fonts are added to this project.',
  font_picker_open: 'A font file picker is already open.',
  font_operation_stale: 'The project changed while Crate was checking fonts. Try again.',
  package_in_flight: 'Packaging is in progress. Try again when it finishes.',
};
let packageReviewFontState = { projectId: null, families: [], selected: new Set(), choices: [] };

function canRefreshPackageReviewFrom(reviewSessionId, reviewProjectId, reviewSelectionEpoch) {
  return reviewSessionId === packageReviewModalSessionId &&
    reviewProjectId === state.selectedProjectId &&
    reviewSelectionEpoch === projectSelectionEpoch &&
    (!reviewSessionId || isCurrentModalLease('modal-package', reviewSessionId));
}

async function runPackageReviewFontAction(action, describeResult) {
  const reviewSessionId = packageReviewModalSessionId;
  const projectId = state.selectedProjectId;
  const reviewSelectionEpoch = projectSelectionEpoch;
  if (!projectId || packageReviewConfirmationInFlight) return;
  const controls = [...document.querySelectorAll('#package-review-fonts button, #package-review-fonts input')];
  controls.forEach(control => { control.disabled = true; });
  const returnControl = $('#btn-back-package');
  if (returnControl && !returnControl.disabled) returnControl.focus({ preventScroll: true });
  state.packageReviewToken = null;
  const confirmButton = $('#btn-confirm-package');
  if (confirmButton) confirmButton.disabled = true;
  let message = '';
  let failed = false;
  try {
    const result = await action(projectId);
    if (result?.error) {
      failed = true;
      message = FONT_ACTION_ERRORS[result.error] || 'Crate couldn\'t update fonts. Try again.';
    } else {
      message = describeResult ? describeResult(result) : 'Fonts updated.';
    }
  } catch (error) {
    logRendererError('Font update failed', error);
    failed = true;
    message = 'Crate couldn\'t update fonts. Try again.';
  }
  if (canRefreshPackageReviewFrom(reviewSessionId, projectId, reviewSelectionEpoch)) {
    await showPackageModal(failed
      ? { message, runPreScan: false, outputPath: state.packageOutputPath || undefined }
      : { successMessage: message, runPreScan: false, outputPath: state.packageOutputPath || undefined });
  } else {
    controls.forEach(control => { control.disabled = false; });
  }
}

function describeInstalledFontAddResult(result) {
  const parts = [];
  parts.push(result.added === 1 ? 'Added 1 font.' : `Added ${result.added || 0} fonts.`);
  if (result.refused?.length) parts.push(`${result.refused.length} can't be included.`);
  if (result.unconfirmed?.length) parts.push(`${result.unconfirmed.length} couldn't be confirmed in their installed files.`);
  if (result.notStored) parts.push(`${result.notStored} couldn't be added because this project has too many fonts.`);
  if (result.choices?.length) parts.push('Choose which copy to use below.');
  return parts.join(' ');
}

function renderPackageReviewFontPicker() {
  const list = $('#package-review-font-picker-list');
  const search = $('#package-review-font-search');
  const addButton = $('#btn-font-picker-add');
  if (!list) return;
  const query = (search?.value || '').trim().toLowerCase();
  list.innerHTML = '';
  const families = packageReviewFontState.families
    .filter(item => !query || item.family.toLowerCase().includes(query)).slice(0, 300);
  if (!families.length) {
    const empty = document.createElement('p');
    empty.className = 'package-review-font-family-note';
    empty.textContent = packageReviewFontState.families.length ? 'No installed fonts match.' : 'No installed fonts found.';
    list.appendChild(empty);
  }
  families.forEach((item, index) => {
    const id = `package-review-font-family-${index}`;
    const wrap = document.createElement('div');
    wrap.className = `package-review-font-family${item.status === 'excluded' ? ' is-excluded' : ''}`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.id = id;
    box.disabled = item.status === 'excluded';
    box.checked = !box.disabled && packageReviewFontState.selected.has(item.family);
    box.addEventListener('change', () => {
      if (box.checked) packageReviewFontState.selected.add(item.family);
      else packageReviewFontState.selected.delete(item.family);
      if (addButton) addButton.disabled = packageReviewFontState.selected.size === 0;
    });
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = item.family;
    const note = document.createElement('div');
    note.className = 'package-review-font-family-note';
    note.textContent = item.status === 'excluded' ? item.reasonText : (item.styles || []).join(', ');
    wrap.append(box, label, note);
    list.appendChild(wrap);
  });
  if (addButton) addButton.disabled = packageReviewFontState.selected.size === 0;
}

async function openPackageReviewFontPicker() {
  const picker = $('#package-review-font-picker');
  const opener = $('#btn-add-installed-fonts');
  const projectId = state.selectedProjectId;
  if (!picker || !projectId) return;
  if (!picker.classList.contains('hidden')) {
    closePackageReviewFontPicker();
    return;
  }
  const summary = $('#package-review-fonts-summary');
  if (opener) opener.disabled = true;
  let result;
  try {
    result = await window.crate.listInstalledFonts(projectId);
  } catch (error) {
    logRendererError('Installed font listing failed', error);
    result = { error: 'font_registry_unavailable' };
  } finally {
    if (opener) opener.disabled = false;
  }
  if (projectId !== state.selectedProjectId) return;
  if (result?.error || !Array.isArray(result?.families)) {
    if (summary) summary.textContent = FONT_ACTION_ERRORS[result?.error] || FONT_ACTION_ERRORS.font_registry_unavailable;
    return;
  }
  packageReviewFontState = { ...packageReviewFontState, projectId, families: result.families, selected: new Set() };
  picker.classList.remove('hidden');
  opener?.setAttribute('aria-expanded', 'true');
  const search = $('#package-review-font-search');
  if (search) search.value = '';
  renderPackageReviewFontPicker();
  search?.focus({ preventScroll: true });
}

function closePackageReviewFontPicker() {
  $('#package-review-font-picker')?.classList.add('hidden');
  $('#btn-add-installed-fonts')?.setAttribute('aria-expanded', 'false');
  packageReviewFontState.selected = new Set();
}

function renderPackageReviewFontChoices(projectId) {
  const region = $('#package-review-font-choices');
  if (!region) return;
  region.innerHTML = '';
  const choices = packageReviewFontState.projectId === projectId ? packageReviewFontState.choices : [];
  region.classList.toggle('hidden', choices.length === 0);
  for (const choice of choices) {
    const wrap = document.createElement('div');
    wrap.className = 'package-review-font-choice';
    const title = document.createElement('div');
    title.textContent = `More than one installed file provides ${choice.label}. Choose the one to package.`;
    const actions = document.createElement('div');
    actions.className = 'package-review-font-row-actions';
    for (const option of choice.options || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'package-review-font-action';
      button.textContent = [option.fileName, option.version, option.location].filter(Boolean).join(' · ');
      button.addEventListener('click', () => runPackageReviewFontAction(async id => {
        const result = await window.crate.chooseInstalledFontCopy(id, option.id);
        if (!result?.error) {
          packageReviewFontState.choices = packageReviewFontState.choices.filter(item => item !== choice);
        }
        return result;
      }, () => 'Font added.'));
      actions.appendChild(button);
    }
    wrap.append(title, actions);
    region.appendChild(wrap);
  }
}

function getFontRowSummaryLine(row) {
  const version = row.faces?.[0]?.version;
  return [row.fileName, version, FONT_ORIGIN_LABELS[row.origin] || ''].filter(Boolean).join(' · ');
}

function createPackageReviewFontRow(row, projectId) {
  const item = document.createElement('li');
  item.className = 'package-review-font-row';
  const title = document.createElement('div');
  title.className = 'package-review-font-row-title';
  const name = document.createElement('span');
  name.className = 'package-review-font-name';
  name.textContent = row.label || row.fileName;
  const status = document.createElement('span');
  status.className = `package-review-font-status is-${row.outcome}`;
  // A font the designer excluded (on its row or as an asset) reads Excluded.
  status.textContent = row.outcome === 'included' && row.packageFolder
    ? `Included · ${row.packageFolder === 'Package root' ? 'Package root' : `${row.packageFolder} folder`}`
    : (row.reason === 'removed' || row.reason === 'asset-excluded'
      ? 'Excluded' : FONT_STATUS_LABELS[row.outcome] || 'Not included');
  title.append(name, status);
  item.appendChild(title);
  const meta = document.createElement('div');
  meta.className = 'package-review-font-meta';
  meta.textContent = getFontRowSummaryLine(row);
  item.appendChild(meta);
  if (row.collection || row.variable || (row.faces || []).length > 1) {
    const contents = document.createElement('div');
    contents.className = 'package-review-font-contents';
    contents.textContent = `${row.collection ? 'Collection. ' : ''}Contains: ${row.contents}`;
    item.appendChild(contents);
  }
  if (row.basis === 'verified-release') {
    const basis = document.createElement('div');
    basis.className = 'package-review-font-reason';
    basis.textContent = 'This exact file matches an open-licence font release on Crate\'s verified list. Its published licence file is added beside it.';
    item.appendChild(basis);
  }
  if (row.reasonText && row.outcome !== 'included') {
    const reason = document.createElement('div');
    reason.className = 'package-review-font-reason';
    reason.textContent = row.reasonText;
    item.appendChild(reason);
  }
  if (row.canConfirm && row.statement && row.sha256) {
    const id = `package-review-font-confirm-${row.key}`;
    const confirm = document.createElement('div');
    confirm.className = 'package-review-font-confirm';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.id = id;
    box.checked = row.confirmed === true;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = row.statement;
    const note = document.createElement('div');
    note.className = 'package-review-font-confirm-note';
    note.textContent = 'This records your statement for this exact file. Crate doesn\'t check licences. If the file changes, confirm again.';
    box.addEventListener('change', () => runPackageReviewFontAction(
      id => window.crate.confirmFontLicence(id, row.key, row.sha256, box.checked),
      () => (box.checked ? 'Font confirmed.' : 'Confirmation removed.')));
    confirm.append(box, label, note);
    item.appendChild(confirm);
  }
  const actions = document.createElement('div');
  actions.className = 'package-review-font-row-actions';
  if (row.canInclude) {
    const include = document.createElement('button');
    include.type = 'button';
    include.className = 'package-review-font-action';
    include.textContent = 'Include';
    include.setAttribute('aria-label', `Include ${row.fileName}`);
    include.addEventListener('click', () => runPackageReviewFontAction(id => window.crate.setFontRowChoice(id, row.key, 'include'), () => 'Font updated.'));
    actions.appendChild(include);
  }
  if (row.canRemove) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'package-review-font-action';
    // Package decision wording: Exclude (the internal choice stays 'remove').
    remove.textContent = 'Exclude';
    remove.setAttribute('aria-label', `Exclude ${row.fileName}`);
    remove.addEventListener('click', () => runPackageReviewFontAction(id => window.crate.setFontRowChoice(id, row.key, 'remove'), () => 'Font excluded.'));
    actions.appendChild(remove);
  }
  if (actions.childElementCount) item.appendChild(actions);
  return item;
}

function renderPackageReviewFonts(project, review) {
  const section = $('#package-review-fonts');
  if (!section) return;
  const fonts = review?.fonts && Array.isArray(review.fonts.rows) ? review.fonts : { rows: [], includedCount: 0, notIncludedCount: 0 };
  const canEdit = review?.materializable !== false && typeof review?.token === 'string';
  section.classList.toggle('hidden', !canEdit && fonts.rows.length === 0);
  if (packageReviewFontState.projectId !== project.id) {
    packageReviewFontState = { projectId: project.id, families: [], selected: new Set(), choices: [] };
  }
  closePackageReviewFontPicker();
  const summary = $('#package-review-fonts-summary');
  if (summary) {
    if (!fonts.rows.length) {
      summary.textContent = 'No fonts added. Crate doesn\'t check which fonts your documents use.';
    } else {
      const included = fonts.includedCount || 0;
      const notIncluded = fonts.notIncludedCount || 0;
      summary.textContent = `${included} font file${included === 1 ? '' : 's'} will be included. ` +
        `${notIncluded} ${notIncluded === 1 ? 'is' : 'are'} not included. Crate doesn't check which fonts your documents use.` +
        (fonts.noteWritten ? ' A note in the package lists the included fonts and the fonts you added that couldn\'t be included.' : '');
    }
  }
  ['#btn-add-installed-fonts', '#btn-add-font-files'].forEach(selector => {
    const button = $(selector);
    if (button) button.disabled = !canEdit;
  });
  const list = $('#package-review-font-list');
  if (list) {
    list.innerHTML = '';
    fonts.rows.forEach(row => list.appendChild(createPackageReviewFontRow(row, project.id)));
  }
  renderPackageReviewFontChoices(project.id);
}

function bindPackageReviewFontControls() {
  $('#btn-add-installed-fonts')?.addEventListener('click', () => { openPackageReviewFontPicker(); });
  $('#btn-font-picker-cancel')?.addEventListener('click', () => {
    closePackageReviewFontPicker();
    $('#btn-add-installed-fonts')?.focus({ preventScroll: true });
  });
  $('#package-review-font-search')?.addEventListener('input', () => renderPackageReviewFontPicker());
  $('#btn-font-picker-add')?.addEventListener('click', () => {
    const families = [...packageReviewFontState.selected];
    if (!families.length) return;
    runPackageReviewFontAction(async id => {
      const result = await window.crate.addInstalledFonts(id, families);
      if (!result?.error) packageReviewFontState.choices = result.choices || [];
      return result;
    }, describeInstalledFontAddResult);
  });
  $('#btn-add-font-files')?.addEventListener('click', () => runPackageReviewFontAction(
    id => window.crate.addFontFiles(id),
    result => (result.canceled ? '' : [
      result.added === 1 ? 'Added 1 font file.' : `Added ${result.added || 0} font files.`,
      result.notStored ? `${result.notStored} couldn't be added because this project has too many fonts.` : '',
    ].filter(Boolean).join(' '))));
}

function renderPackageReview(project, review, message = '', suppliedLease = null) {
  if (!project?.id || review?.projectId !== project.id) return false;
  const lease = suppliedLease || claimModalLease('modal-package');
  if (!lease) return false;
  setActiveFileVisualProject(project && project.id);
  packageReviewModalProjectId = project?.id || null;
  packageReviewModalSelectionEpoch = projectSelectionEpoch;
  packageReviewModalRequestId = packageReviewRequestId;
  packageReviewModalSessionId = lease.sessionId;
  // Set only by this window, when no file list is available for this review.
  const inventoryUnavailable = review?.inventoryUnavailable === true;
  const hasContinuationChoices = getContinuationCandidates(review).length > 0;
  const hasUnresolvedContinuation = review?.error === 'working_source_continuation_choice_required' ||
    (Array.isArray(review?.sourceContinuation?.candidates) && review.sourceContinuation.candidates.length > 0);
  const hasWorkingFileChoices = review?.error === 'working_file_choice_required' ||
    (review?.workingFileChoices?.version === 1 && (review.workingFileChoices.blocked === true || review.workingFileChoices.choices?.length > 0));
  const canPackage = !inventoryUnavailable && !hasWorkingFileChoices && !hasUnresolvedContinuation && !hasContinuationChoices && review.materializable !== false && typeof review.token === 'string';
  renderSourceContinuationChoices(project, review, lease);
  state.packageReviewToken = canPackage ? review.token : null;

  $('#modal-project-name').textContent = project.name;
  const portableRow = $('#package-portable-pictures-row');
  const portableToggle = $('#toggle-package-portable-pictures');
  if (portableRow) portableRow.classList.toggle('hidden', !(inventoryUnavailable ? [] : review.files || []).some(file => file.ext === '.pptx'));
  if (portableToggle) portableToggle.checked = review.planSummary?.portablePictures === true;

  const hasFigmaContext = projectHasFigmaContext(project);
  const figmaScopeRow = $('#modal-figma-scope-row');
  const figmaScopeValue = $('#modal-figma-scope');
  if (figmaScopeRow) {
    figmaScopeRow.classList.toggle('hidden', !hasFigmaContext);
  }
  if (figmaScopeValue) {
    figmaScopeValue.textContent = hasFigmaContext ? getProjectFigmaScopeLabel(project) : '';
  }
  const modalWarning = $('#modal-figma-warning');
  if (modalWarning) {
    const warning = hasFigmaContext ? getProjectFigmaWarning(project) : '';
    modalWarning.textContent = warning ? getPackageReviewFigmaWarningLine(project) : '';
    modalWarning.style.display = warning ? 'block' : 'none';
  }
  const presentationReminder = $('#modal-presentation-reminder');
  if (presentationReminder) {
    presentationReminder.classList.toggle('hidden', !isPresentationWorkflow(project));
  }
  // Needs Save rows are never part of the package, so Package Review says
  // which linked assets this package leaves out. Packaging stays allowed.
  // Reviews that still need a working-file choice can't be packaged and may
  // be rendered before the project is refreshed, so they don't show it.
  const needsSaveReminder = $('#modal-needs-save-reminder');
  const confirmForReminder = $('#btn-confirm-package');
  if (needsSaveReminder) {
    // Callers can hold a project captured before the pre-scan and review
    // preparation; read the current rows so a save in between is reflected.
    const currentProject = state.projects.find(item => item.id === project.id) || project;
    const needsSave = canPackage
      ? getNeedsSaveFiles(getVisiblePendingAssetEntries(currentProject).map(entry => entry.rawFile))
      : [];
    const copy = needsSave.length ? getNeedsSaveSentence(needsSave) : '';
    fillNeedsSaveReminder(needsSaveReminder, copy);
    needsSaveReminder.classList.toggle('hidden', !copy);
    if (confirmForReminder) {
      if (copy) confirmForReminder.setAttribute('aria-describedby', 'modal-needs-save-reminder');
      else confirmForReminder.removeAttribute('aria-describedby');
    }
  }
  const reviewMessage = $('#modal-package-review-message');
  if (reviewMessage) {
    // PR #385 (P4): a notice main requires on the review (review.message) is
    // shown with any transient message (a layout or picture confirmation, a
    // recovery line), never replaced by it.
    const visibleMessage = [message, review.message]
      .filter((value, index, all) => typeof value === 'string' && value && all.indexOf(value) === index)
      .join(' ');
    reviewMessage.textContent = visibleMessage;
    reviewMessage.classList.remove('hidden');
    reviewMessage.classList.toggle('is-empty', !visibleMessage);
  }
  const confirmButton = $('#btn-confirm-package');
  if (confirmButton) confirmButton.disabled = !canPackage;
  const ready = $('#package-review-ready');
  if (ready) {
    ready.textContent = canPackage ? 'Ready to package' : 'Review required';
    ready.classList.toggle('is-blocked', !canPackage);
  }

  const reviewFiles = !inventoryUnavailable && Array.isArray(review.files) ? review.files : [];
  const presentedReviewFiles = reviewFiles;
  packageReviewContents = { project, files: reviewFiles, expanded: false, lease, ...(inventoryUnavailable ? { inventoryUnavailable: true } : {}) };
  renderPackageReviewContents();
  renderPackageReviewFonts(project, review);

  const total = $('#package-review-total');
  if (total) {
    total.textContent = inventoryUnavailable
      ? 'Visual assets unavailable'
      : `${reviewFiles.length} visual asset${reviewFiles.length === 1 ? '' : 's'}`;
  }
  const appChips = $('#package-review-apps');
  if (appChips) {
    appChips.innerHTML = '';
    const seenApps = new Set();
    for (const file of presentedReviewFiles) {
      const app = getFileAppPresentation(file, project, hasFigmaContext);
      if (app.family === 'generic' || seenApps.has(app.family)) continue;
      seenApps.add(app.family);
      const chip = document.createElement('span');
      chip.className = `package-app-chip ${app.className}`;
      chip.textContent = app.label;
      appChips.appendChild(chip);
    }
    if (hasFigmaContext && !seenApps.has('figma')) {
      const chip = document.createElement('span');
      chip.className = 'package-app-chip figma';
      chip.textContent = `Figma · ${getProjectFigmaScopeLabel(project)}`;
      appChips.appendChild(chip);
    }
  }

  const summaryList = $('#package-review-summary-list');
  if (summaryList) {
    summaryList.innerHTML = '';
    const existingCount = presentedReviewFiles.filter(file => file.assetOrigin === 'existing' && file.projectRole !== 'source').length;
    const addedCount = presentedReviewFiles.filter(file => file.assetOrigin === 'added' && file.projectRole !== 'source').length;
    const workingCount = presentedReviewFiles.filter(file => file.projectRole === 'source').length;
    const needsLinkingCount = presentedReviewFiles.filter(file => file.status && file.status !== 'ready').length;
    const countText = count => (inventoryUnavailable ? 'Unavailable' : count);
    appendDefinitionRow(summaryList, 'Working files', countText(workingCount));
    appendDefinitionRow(summaryList, 'Existing assets', countText(existingCount));
    appendDefinitionRow(summaryList, 'Added while working', countText(addedCount));
    appendDefinitionRow(summaryList, 'Needs Review', countText(needsLinkingCount), needsLinkingCount ? 'warning' : '');
    if (!canPackage && needsLinkingCount === 0) {
      appendDefinitionRow(summaryList, 'Package status', 'Review required', 'warning');
    }
  }

  const reviewLayoutMode = review.planSummary?.outputLayoutMode === PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
    ? PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
    : review.planSummary?.outputLayoutMode === PACKAGE_OUTPUT_LAYOUT_MODES.FLAT
      ? PACKAGE_OUTPUT_LAYOUT_MODES.FLAT
      : getPackageOutputLayoutMode();
  syncPackageOutputLayoutControls(reviewLayoutMode);

  // Folder name preview
  const folderName = resolveNamingTemplate(state.settings.namingTemplate, project.name);
  $('#modal-folder-name').textContent = review.folderName || folderName;

  // Destination
  $('#modal-dest-path').textContent = getPackageDestinationLabel(state.packageOutputPath);

  openPackageReviewDialog(lease);
  if (message && reviewMessage) reviewMessage.focus?.({ preventScroll: true });
  return true;
}

async function getUnavailableRendererReviewFiles(project) {
  const workspace = await ensureProjectAssetWorkspace(project, { allowDisplayFallback: false });
  if (Array.isArray(workspace?.files)) return { files: workspace.files, inventoryUnavailable: false };
  // A raw project record cannot reliably reproduce stable exclusion identities.
  // Show no guessed inventory when the authoritative workspace is unavailable.
  return { files: [], inventoryUnavailable: true };
}

async function createUnavailableRendererReview(project, message) {
  const excludedKeys = new Set(project?.excludedAssetKeys || []);
  const { files: reviewFiles, inventoryUnavailable } = await getUnavailableRendererReviewFiles(project);
  const includedFiles = reviewFiles.filter(file => {
    if (typeof file?.included === 'boolean') return file.included;
    if (file?.excluded === true) return false;
    const exclusionKey = getAssetReviewExclusionKey(file);
    return !(exclusionKey && excludedKeys.has(exclusionKey));
  });
  return {
    projectId: project?.id || state.selectedProjectId,
    files: includedFiles.map(file => {
      const evidence = file?.captureEvidence && typeof file.captureEvidence === 'object'
        ? file.captureEvidence
        : {};
      const dependency = typeof evidence.relationshipSourcePath === 'string' ||
        typeof evidence.sourceDocumentPath === 'string';
      const projectRole = ['source', 'asset'].includes(file?.effectiveRole)
        ? file.effectiveRole
        : ['source', 'asset'].includes(file?.projectRole)
          ? file.projectRole
          : (dependency || !PRIMARY_WORKING_FILE_EXTS.has(getFileExtension(file)) ? 'asset' : 'source');
      const sourceName = [file?.sourceName, evidence.sourceName, projectRole === 'source' ? file?.name : null]
        .map(sanitizeRendererSourceName)
        .find(Boolean) || null;
      return {
        name: typeof file?.name === 'string' && file.name ? file.name : 'Unavailable file',
        ext: getFileExtension(file),
        embedded: file?.embedded === true,
        linked: dependency,
        appFamily: evidence.appFamily || file?.appFamily || getAppFamilyFromExtension(file),
        sourceName,
        assetOrigin: ['existing', 'added'].includes(file?.assetOrigin)
          ? file.assetOrigin
          : (projectRole === 'source' ? 'added' : 'existing'),
        projectRole,
        protectedSource: file?.protectedSource === true || projectRole === 'source',
        sourceRecoveryAllowed: file?.sourceRecoveryAllowed === true,
        excluded: false,
        visualIdentity: null,
        visualRevision: null,
        selectionUnavailable: true,
        status: 'unavailable',
      };
    }),
    totalFiles: includedFiles.length,
    materializable: false,
    message,
    ...(inventoryUnavailable ? { inventoryUnavailable: true } : {}),
  };
}

function getSafePackageReviewDiagnosticInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function formatPackageReviewDiagnosticSummary(error, diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return '';
  const errorCode = typeof error === 'string' && /^[a-z0-9_]{1,64}$/.test(error)
    ? error
    : null;
  if (!errorCode) return '';

  const parts = [`code ${errorCode}`];
  if (PACKAGE_REVIEW_DIAGNOSTIC_PHASES.has(diagnostics.failurePhase)) {
    parts.push(`phase ${diagnostics.failurePhase}`);
  }
  const metrics = [
    ['phaseElapsedMs', 'elapsed', ' ms'],
    ['candidateCount', 'candidates', ''],
    ['xattrResolvedCount', 'xattr resolved', ''],
    ['metadataFallbackCount', 'metadata fallback', ''],
  ];
  for (const [field, label, suffix] of metrics) {
    const value = getSafePackageReviewDiagnosticInteger(diagnostics[field]);
    if (value !== null) parts.push(`${label} ${value}${suffix}`);
  }
  return `Diagnostic: ${parts.join(' · ')}.`;
}

function getFigmaPackageRecoveryMessage(project) {
  switch (getProjectFigmaFailureCategory(project)) {
    case 'connection':
      return 'Reconnect Figma in Settings, then try packaging again.';
    case 'rate-limited':
      return 'Wait for the Figma cooldown, then try packaging again.';
    case 'file-access':
      return 'Check access or replace the Figma link, then try packaging again.';
    case 'scope':
      return 'Use the exact Figma page or layer link, or replace the Figma link, then try packaging again.';
    case 'too-large':
      return 'This Figma file is too large for Crate to read yet. Remove the Figma link or use a smaller file, then try packaging again.';
    case 'figma-busy':
      return 'Figma did not respond in time. Try packaging again in a moment.';
    case 'figma-changed':
      return 'The Figma file changed. Try packaging again to read the latest version.';
    case 'unknown':
      return 'Use Scan Now in Settings to try again. If it keeps failing, check the Figma link.';
    default:
      return PACKAGE_REVIEW_RECOVERY_MESSAGE;
  }
}

// PR #385 (relay 1): a package scan answered by a first Figma import that is
// still running.  Typed, inventory-free; never leads to prepare by itself.
function isFigmaImportStillRunning(scanResult) {
  const outcome = scanResult && scanResult.figmaImport && scanResult.figmaImport.outcome;
  return outcome === 'started' || outcome === 'running';
}

// Correction 1 (F5): the click's import was stopped by an explicit pause,
// relink or similar while it waited.  Package resets; no review is opened.
function isFigmaImportStopped(scanResult) {
  return !!(scanResult && scanResult.figmaImport && scanResult.figmaImport.outcome === 'stopped');
}

// PR-3b-3: a package scan whose Figma read did not finish in its wait.  The
// read goes on in the background, so trying again soon can succeed.
const FIGMA_STILL_READING_ERROR_CODE = 'figma_still_reading';
function formatFigmaStillReadingMessage(diagnostics) {
  const megabytes = getSafePackageReviewDiagnosticInteger(diagnostics && diagnostics.figmaReadMegabytes);
  const progress = megabytes !== null && megabytes >= 1 ? `${megabytes} MB read so far` : 'just started';
  return `Crate is still reading this Figma file (${progress}). No package was written. Try again in a moment.`;
}

// Package Review's Figma line: the project's note and its recovery action.
function getPackageReviewFigmaWarningLine(project) {
  const warning = getProjectFigmaWarning(project);
  if (!warning) return '';
  const retryAt = getProjectFigmaRateLimitRetryAt(project);
  const failureCategory = getProjectFigmaFailureCategory(project);
  const displayWarning = getFigmaWarningDisplayText(getFigmaProjectWarningText(warning, project), retryAt, failureCategory);
  // Round 5c: the refused-version-check note is the whole line.  #384 fix
  // c1 (MF-5, Bryant's shared default, as C4 on the card): so is the note
  // of a file Crate has never read.
  const recoveryAction = failureCategory === 'figma-changed' &&
    (isFigmaVersionNotCheckedNote(warning) || isFigmaNeverReadNote(warning))
    ? ''
    : getFigmaFailureAction(failureCategory || 'unknown', retryAt, project);
  return [displayWarning, recoveryAction].filter(Boolean).join(' ');
}

function getPackageReviewRecoveryMessage(error, diagnostics = null, project = null) {
  if (error === FIGMA_STILL_READING_ERROR_CODE) return formatFigmaStillReadingMessage(diagnostics);
  let message = PACKAGE_REVIEW_RECOVERY_MESSAGE;
  if (error === 'package_review_changed') message = PACKAGE_REVIEW_CHANGED_MESSAGE;
  else if (error === 'package_review_unavailable') message = PACKAGE_REVIEW_UNAVAILABLE_MESSAGE;
  else if (error === 'package_scan_incomplete') message = PACKAGE_SCAN_INCOMPLETE_MESSAGE;
  else if (error === 'asset_baseline_scan_incomplete') {
    message = 'File verification incomplete. Open Review to resolve Needs Save or Needs attention.';
  }
  else if (error === 'figma_assets_unavailable') {
    message = 'Some included Figma assets are no longer available in Figma. Exclude them in Review Assets or refresh Figma before packaging.';
  }
  else if (error === 'figma_assets_need_hydration') {
    message = 'Included Figma assets still need to finish downloading before packaging. Click Package again to continue.';
  }
  else if (error === FIGMA_PACKAGE_TRANSFER_ERROR_MESSAGE) message = getFigmaPackageRecoveryMessage(project);
  const diagnosticSummary = formatPackageReviewDiagnosticSummary(error, diagnostics);
  return diagnosticSummary ? `${message} ${diagnosticSummary}` : message;
}

async function showPackageModal({
  opener = null,
  message = '',
  successMessage = '',
  runPreScan = true,
  review: suppliedReview = null,
  outputPath: reviewedOutputPath,
} = {}) {
  if (workingSourceRecoveryOwner) return false;
  const projectId = state.selectedProjectId;
  if (!projectId) return false;
  // A refresh requested by the current package flow is a serialized
  // transition from progress back to review, not a competing modal.
  if (activeModalLease?.id === 'modal-progress' && packageReviewConfirmationInFlight) {
    hidePackageProgressModal();
  }
  const lease = claimModalLease('modal-package', {
    replaceVisible: packageReviewConfirmationInFlight || !state.packageReviewToken,
  });
  if (!lease) return false;
  const modalSessionId = lease.sessionId;
  const requestId = ++packageReviewRequestId;
  const projectRequestGeneration = assetWorkspaceRequestGeneration;
  const selectionEpoch = projectSelectionEpoch;
  const reviewAccountEpoch = accountWorkspaceEpoch;
  const isCurrentRequest = () => (
    packageReviewRequestId === requestId &&
    accountWorkspaceEpoch === reviewAccountEpoch &&
    state.selectedProjectId === projectId &&
    projectSelectionEpoch === selectionEpoch &&
    assetWorkspaceRequestGeneration === projectRequestGeneration &&
    isCurrentModalLease('modal-package', modalSessionId)
  );
  if (!packageReviewOpener && !packageReviewConfirmationInFlight) {
    packageReviewOpener = opener || document.activeElement || null;
  }
  state.packageReviewToken = null;
  let project = state.projects.find(item => item.id === projectId) || null;

  try {
    let preScanProofToken = null;
    if (runPreScan) {
      let scanResult = await Promise.race([
        window.crate.preScanSession(projectId),
        new Promise(resolve => setTimeout(() => resolve(null), 12000))
      ]);
      if (!isCurrentRequest()) return false;
      // PR #385 (relay 1): the click's Figma import is still running; the
      // same click asks again until it ends (the button keeps "Preparing…",
      // the project row shows the import's progress).
      while (isFigmaImportStillRunning(scanResult)) {
        scanResult = await Promise.race([
          window.crate.preScanSession(projectId),
          new Promise(resolve => setTimeout(() => resolve(null), 12000))
        ]);
        if (!isCurrentRequest()) return false;
      }
      if (isFigmaImportStopped(scanResult)) return false;
      if (typeof scanResult?.proofHandoffToken === 'string' && scanResult.proofHandoffToken) {
        preScanProofToken = scanResult.proofHandoffToken;
      }
    }

  const review = suppliedReview || await (
      preScanProofToken
        ? window.crate.preparePackageReview(projectId, reviewedOutputPath, preScanProofToken)
        : (reviewedOutputPath === undefined
          ? window.crate.preparePackageReview(projectId)
          : window.crate.preparePackageReview(projectId, reviewedOutputPath))
  );
  if (!isCurrentRequest()) {
    // A review this request no longer shows must not stay open in main.
    if (review?.projectId === projectId && typeof review.token === 'string') {
      notifyPackageReviewClosed(projectId, review.token);
    }
    return false;
  }
  if (review?.projectId && review.projectId !== projectId) return false;
  // These refusals come with no file list, so the review has no counts to show.
  const refusalInventory = Array.isArray(review?.files) ? {} : { inventoryUnavailable: true };
  if (review?.projectId === projectId && review?.error === 'working_file_choice_required' && project) {
    renderPackageReview(project, { ...review, materializable: false, ...refusalInventory }, message || 'Decide how to use the new working files before packaging.', lease);
    return false;
  }
  if (review?.projectId === projectId && review?.error === 'working_source_continuation_choice_required' && getContinuationCandidates(review).length && project) {
    renderPackageReview(project, { ...review, materializable: false, ...refusalInventory }, message || review.message || '', lease);
    return false;
  }
  if (!review || review.error) {
      if (review?.error === 'asset_baseline_decision_required') {
        const refreshedProjects = await getAccountCurrentProjects();
        if (!isCurrentRequest()) return false;
        state.projects = refreshedProjects;
        project = state.projects.find(item => item.id === projectId) || project;
        // Correction 1 (F1): the review steps aside for the prompt only when
        // main presents the choice; otherwise the ordinary failure below.
        if (project?.assetBaseline?.status === 'decision-required') {
          const workspace = await ensureProjectAssetWorkspace(project, { allowDisplayFallback: false });
          if (!isCurrentRequest()) return false;
          if (state.assetWorkspace === workspace && getPresentableExistingAssetsDecision(project, workspace)) {
            hidePackageReviewDialog({ restoreFocus: false, preserveOpener: true });
            await showExistingAssetsDecisionModal(project, requestId);
            return false;
          }
        }
      }
      try {
        const refreshedProjects = await getAccountCurrentProjects();
        if (!isCurrentRequest()) return false;
        state.projects = refreshedProjects;
        project = state.projects.find(item => item.id === projectId) || project;
      } catch (_) {
        // Keep the last safe project snapshot when refresh is unavailable.
      }
      const failureMessage = message || getPackageReviewRecoveryMessage(
        review?.error || 'package_review_unavailable',
        review?.diagnostics,
        project
      );
      const unavailableReview = await createUnavailableRendererReview(project, failureMessage);
      if (!isCurrentRequest()) return false;
      renderPackageReview(project, unavailableReview, failureMessage, lease);
      return false;
    }

    if (review.projectId !== projectId) return false;

    const refreshedProjects = await getAccountCurrentProjects();
    if (!isCurrentRequest()) return false;
    state.projects = refreshedProjects;
    project = state.projects.find(item => item.id === projectId) || project;
    if (!project) return false;
    renderPackageReview(project, review, successMessage || message, lease);
    return true;
  } catch (error) {
    logRendererError('Package Review recovery failed', error);
    const failureMessage = message || PACKAGE_REVIEW_RECOVERY_MESSAGE;
    if (project && isCurrentRequest()) {
      const unavailableReview = await createUnavailableRendererReview(project, failureMessage);
      if (isCurrentRequest()) renderPackageReview(project, unavailableReview, failureMessage, lease);
    }
    return false;
  } finally {
    const modal = $('#modal-package');
    if (
      packageReviewRequestId === requestId &&
      isCurrentModalLease('modal-package', modalSessionId) &&
      modal?.classList.contains('hidden')
    ) {
      releaseModalLease('modal-package', modalSessionId);
    }
  }
}

function formatFileCount(count, singular = 'file', plural = 'files') {
  return `${count} ${count === 1 ? singular : plural}`;
}

function getPackageIssueMessage(error) {
  return typeof error === 'string' ? error.trim() : '';
}

function renderPackageDetails(result) {
  const details = $('#package-details');
  if (!details) return;

  details.open = false;
  if (!result || state.settings.showPackageDetails === false) {
    details.classList.add('hidden');
    return;
  }

  const copiedCount = Math.max(0, Number(result.copiedCount) || 0);
  const embeddedCount = Math.max(0, Number(result.embeddedCount) || 0);
  const includedCount = copiedCount + embeddedCount;
  const errors = Array.isArray(result.errors) ? result.errors : [];

  $('#package-details-included').textContent = `${formatFileCount(includedCount)} included`;

  $('#package-details-sources').textContent = `${formatFileCount(copiedCount)} gathered`;
  const extractedEl = $('#package-details-extracted');
  if (extractedEl) {
    extractedEl.textContent = `${formatFileCount(embeddedCount, 'extracted media file', 'extracted media files')}`;
  }

  $('#package-details-review').textContent = errors.length === 0
    ? 'No issues found'
    : `${formatFileCount(errors.length, 'issue', 'issues')} need review`;

  const diagnosticsEl = $('#package-details-diagnostics');
  if (diagnosticsEl) {
    diagnosticsEl.textContent = state.settings.includeDiagnosticReport === true
      ? 'Diagnostics on'
      : 'Diagnostics off';
  }

  const issuesEl = $('#package-details-issues');
  if (issuesEl) {
    issuesEl.innerHTML = '';
    const issueMessages = errors.map(getPackageIssueMessage).filter(Boolean);
    for (const message of issueMessages) {
      const item = document.createElement('li');
      item.textContent = message;
      issuesEl.appendChild(item);
    }
    issuesEl.classList.toggle('hidden', issueMessages.length === 0);
  }

  details.classList.remove('hidden');
}

async function confirmPackage() {
  let project = state.projects.find(p => p.id === state.selectedProjectId);
  const confirmButton = $('#btn-confirm-package');
  if (
    !project ||
    packageDestinationPicker ||
    !state.packageReviewToken ||
    confirmButton?.disabled ||
    packageReviewModalProjectId !== project.id ||
    packageReviewModalSelectionEpoch !== projectSelectionEpoch ||
    packageReviewModalRequestId !== packageReviewRequestId ||
    packageReviewModalSessionId === null
  ) return;

  const reviewToken = state.packageReviewToken;
  const reviewProjectId = project.id;
  const reviewSelectionEpoch = projectSelectionEpoch;
  const reviewRequestId = packageReviewModalRequestId;
  const reviewModalSessionId = packageReviewModalSessionId;
  const confirmationId = ++packageReviewConfirmationId;
  const isCurrentConfirmation = () => (
    packageReviewConfirmationId === confirmationId &&
    state.selectedProjectId === reviewProjectId &&
    projectSelectionEpoch === reviewSelectionEpoch &&
    packageReviewRequestId === reviewRequestId &&
    packageReviewModalRequestId === reviewRequestId &&
    packageReviewModalSessionId === reviewModalSessionId
  );
  if (confirmButton) confirmButton.disabled = true;
  packageReviewConfirmationInFlight = true;
  syncPackageReviewReturnControls();
  try {
    hidePackageReviewDialog({ preserveOpener: true });
    packageReviewModalProjectId = reviewProjectId;
    packageReviewModalSelectionEpoch = reviewSelectionEpoch;
    packageReviewModalRequestId = reviewRequestId;
    packageReviewModalSessionId = reviewModalSessionId;

    // M5: Show folder picker FIRST (before progress modal) to avoid flicker on cancel
    let outputPath = state.packageOutputPath;
    if (!outputPath) {
      const pickerOperation = { confirmationId };
      if (!acquirePackageDestinationPicker(pickerOperation)) return;
      try {
        outputPath = await window.crate.selectOutputFolder();
      } finally {
        // Navigation retires the result, not the native-bound request. Keep
        // the shared owner until this bridge invocation actually settles.
        releasePackageDestinationPicker(pickerOperation);
      }
      if (!isCurrentConfirmation()) return;
      if (!outputPath) {
        if (isCurrentConfirmation()) openPackageReviewDialog();
        return;
      }
      state.packageOutputPath = outputPath;
    }

    if (!isCurrentConfirmation()) return;

    if (!showPackageProgressModal()) return;
    let scanResult = await Promise.race([
      window.crate.preScanSession(project.id),
      new Promise(resolve => setTimeout(() => resolve(null), 12000))
    ]);
    if (!isCurrentConfirmation()) return;
    while (isFigmaImportStillRunning(scanResult)) {
      scanResult = await Promise.race([
        window.crate.preScanSession(project.id),
        new Promise(resolve => setTimeout(() => resolve(null), 12000))
      ]);
      if (!isCurrentConfirmation()) return;
    }
    if (isFigmaImportStopped(scanResult)) {
      state.packageReviewToken = null;
      notifyPackageReviewClosed(project.id, reviewToken);
      return;
    }
    const preScanProofToken = typeof scanResult?.proofHandoffToken === 'string' && scanResult.proofHandoffToken
      ? scanResult.proofHandoffToken
      : null;
    if (scanResult) {
      state.projects = await getAccountCurrentProjects();
      if (!isCurrentConfirmation()) return;
      project = state.projects.find(p => p.id === project.id) || project;
    }

    state.packageReviewToken = null;
    const result = preScanProofToken
      ? await window.crate.packageProject(project.id, outputPath, reviewToken, preScanProofToken)
      : await window.crate.packageProject(project.id, outputPath, reviewToken);
    if (!isCurrentConfirmation()) return;
    if (!result || result.error) {
      const typedError = result?.error || 'package_failed';
      if (typedError === 'limit_reached') {
        state.packageReviewToken = null;
        const opener = hidePackageReviewDialog();
        hidePackageProgressModal();
        showPackageLimitModal(result, opener);
        return;
      }
      const suppliedReview = typedError === 'package_review_changed' ? result?.review || null : null;
      const destinationReviewRequired = !suppliedReview && (
        typedError === 'package_output_changed' || result?.reason === 'package_destination_changed'
      );
      const recoveryMessage = suppliedReview?.materializable === false
        ? suppliedReview.message || PACKAGE_REVIEW_UNAVAILABLE_MESSAGE
        : getPackageReviewRecoveryMessage(typedError, result?.diagnostics, project);
      hidePackageProgressModal();
      await showPackageModal({
        message: recoveryMessage,
        runPreScan: false,
        review: suppliedReview,
        outputPath: destinationReviewRequired ? outputPath : undefined,
      });
      return;
    }

    const totalPackaged = (result.copiedCount || 0) + (result.embeddedCount || 0);
    $('#success-message').textContent = `${totalPackaged} file${totalPackaged !== 1 ? 's' : ''} packaged.`;
    $('#success-path').textContent = result.folderPath;
    renderPackageDetails(result);
    state.lastPackagedPath = result.folderPath;
    hidePackageProgressModal();
    hidePackageReviewDialog({ preserveOpener: true });
    showPackageSuccessModal();

    try {
      state.projects = await getAccountCurrentProjects();
      state.usage = await window.crate.getUsage();
      renderFiles();
      renderFooter();
    } catch (refreshError) {
      logRendererError('Package completed, but the project summary could not refresh', refreshError);
    }
  } catch (error) {
    logRendererError('Package Review confirmation failed', error);
    if (!isCurrentConfirmation()) return;
    state.packageReviewToken = null;
    hidePackageProgressModal();
    await showPackageModal({ message: PACKAGE_REVIEW_RECOVERY_MESSAGE, runPreScan: false });
  } finally {
    if (packageReviewConfirmationId !== confirmationId) return;
    packageReviewConfirmationInFlight = false;
    syncPackageReviewReturnControls();
    hidePackageProgressModal();
    syncPackageDestinationControls();
  }
}

// ===== Delete Project =====
function showDeleteConfirmation(projectId, projectName) {
  const lease = claimModalLease('modal-delete-confirm');
  if (!lease) return false;
  state.pendingDeleteId = projectId;
  $('#delete-confirm-title').textContent = `Remove ${projectName} from Crate?`;
  $('#delete-confirm-desc').textContent = 'The files on your computer are not affected.';
  $('#modal-delete-confirm').classList.remove('hidden');
  setModalBackgroundState(true);
  return true;
}

async function confirmDeleteProject() {
  if (!state.pendingDeleteId) return;

  await window.crate.deleteProject(state.pendingDeleteId);

  // If we deleted the selected project, clear selection
  if (state.selectedProjectId === state.pendingDeleteId) {
    setSelectedProject(null);
  }

  state.pendingDeleteId = null;
  state.projects = await getAccountCurrentProjects();
  $('#modal-delete-confirm').classList.add('hidden');
  releaseModalLease('modal-delete-confirm');
  setModalBackgroundState(false);
  renderProjects();
  renderFooter();
}

// ===== Clear All Projects =====
async function confirmClearAll() {
  await window.crate.deleteAllProjects();
  setSelectedProject(null);
  state.projects = await getAccountCurrentProjects();
  $('#modal-clear-all').classList.add('hidden');
  releaseModalLease('modal-clear-all');
  setModalBackgroundState(false);
  renderProjects();
  renderFooter();
}

// ===== Event Listeners =====
function setupEventListeners() {
  if (rendererEventListenersBound) return;
  rendererEventListenersBound = true;
  setupWindowActivityListeners();

  // Tab switching
  $$('.app-tab').forEach(tab => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  // New project buttons
  $('#btn-start-project').addEventListener('click', showNewProjectForm);
  $('#btn-add-project').addEventListener('click', showNewProjectForm);
  $('#btn-cancel-project').addEventListener('click', hideNewProjectForm);
  $('#btn-create-project').addEventListener('click', createProject);

  // Project name input -> update preview
  $('#input-project-name').addEventListener('input', updateNamingPreview);

  // Enter key in project name
  $('#input-project-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!isProjectCreationLocked()) createProject();
    }
    if (e.key === 'Escape' && !isProjectCreationLocked()) hideNewProjectForm();
  });

  // Project Workspace tab
  $('#btn-add-files').addEventListener('click', async (event) => {
    if (!state.selectedProjectId) {
      showToast('Select a project first');
      return;
    }
    const button = event.currentTarget || $('#btn-add-files');
    const operationId = typeof window.crypto?.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : `add-files-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const operation = { projectId: state.selectedProjectId, operationId };
    const selectionEpoch = projectSelectionEpoch;
    const selectionIntentEpoch = projectSelectionIntentEpoch;
    activeAddFilesOperation = operation;
    try {
      await runRendererAction(`add-files:${state.selectedProjectId}`, button, 'Adding…', async () => {
        const result = await window.crate.addFiles(operation.projectId, operation.operationId);
        if (result?.success === false) {
          const reconciled = await reconcileAddFilesRendererState(operation, selectionEpoch, selectionIntentEpoch);
          if (!reconciled) return;
          if (result.error === 'add_files_partial_scan_failure') {
            const count = Number.isSafeInteger(result.failedCount) ? result.failedCount : 1;
            showToast(`${count} file${count === 1 ? '' : 's'} could not be scanned. Successful files were kept.`);
          } else {
            showToast('Crate could not add the selected files. Try again.');
          }
          return;
        }
        if (Array.isArray(result)) {
          await reconcileAddFilesRendererState(operation, selectionEpoch, selectionIntentEpoch);
        }
      }, '+ Add Files');
    } catch (error) {
      logRendererError('Add Files failed', error);
      if (activeAddFilesOperation === operation) {
        showToast('Crate could not add files. Try again.');
      }
    } finally {
      if (activeAddFilesOperation === operation) activeAddFilesOperation = null;
    }
  });

  $('#btn-package').addEventListener('click', async (event) => {
    const button = event.currentTarget || $('#btn-package');
    const projectId = state.selectedProjectId;
    if (!projectId) return;

    const project = state.projects.find(p => p.id === projectId);
    // PR #385: derived from the project view itself.  A project that links
    // Figma and has not established its Figma baseline still owes (or runs)
    // its first import: its Existing Assets decision waits for that
    // population (D-4), and Package goes through the import (relay 1).
    const linksFigma = !!project && ((project.figmaTrackedFiles || []).length > 0 ||
      (project.figmaSession?.teamIds || []).length > 0);
    const figmaBaselinePending = linksFigma && !Number.isSafeInteger(project.figmaAssetBaselineEstablishedAt);
    // Correction 1 (F1): Package continues when the prompt is not shown.
    if (project && project.assetBaseline && project.assetBaseline.status === 'decision-required' &&
        !figmaBaselinePending && await showExistingAssetsDecisionModal(project)) {
      return;
    }
    if (state.selectedProjectId !== projectId) return;
    // PR #385 (relay 1): a project whose first Figma import is owed or
    // running packages through that import, even with no file yet.
    const packagesThroughFigmaImport = figmaBaselinePending && project.status === 'watching' &&
      !(project.files || []).some(file => file && file.source === 'figma-auto');
    if (!project || (project.files.length === 0 && !packagesThroughFigmaImport)) {
      showToast('No files captured. Add files to package.');
      return;
    }
    // M4: Confirm before re-packaging an already-packaged project
    if (project.status === 'packaged') {
      const ok = confirm('This project was already packaged. Package again?');
      if (!ok) return;
    }
    try {
      await runRendererAction(`package-review:${projectId}`, button, 'Preparing…', () => showPackageModal({ opener: button }), 'Package Project');
    } catch (error) {
      logRendererError('Package Review preparation failed', error);
      showToast('Package Review could not open. Try again.');
    }
  });

  // Package modal
  $('#btn-cancel-package').addEventListener('click', changePackageReviewSelection);
  $('#btn-back-package')?.addEventListener('click', changePackageReviewSelection);
  $('#btn-toggle-package-contents')?.addEventListener('click', togglePackageReviewContents);
  $('#modal-package').addEventListener('keydown', handlePackageReviewKeydown);
  for (const type of ['blur', 'wheel', 'pointerdown', 'touchstart']) {
    $('#package-review-contents')?.addEventListener(type, cancelPackageReviewEnd, { passive: true });
  }

  $('#btn-confirm-package').addEventListener('click', confirmPackage);

  $('#btn-include-existing-assets').addEventListener('click', () => submitExistingAssetsDecision('include'));
  $('#btn-skip-existing-assets').addEventListener('click', () => submitExistingAssetsDecision('skip'));
  $('#btn-include-all-existing').addEventListener('click', () => submitAssetReviewBatchDecision('include'));
  $('#btn-skip-all-existing').addEventListener('click', () => submitAssetReviewBatchDecision('skip'));

  $('#btn-review-assets').addEventListener('click', openAssetReviewWorkspace);
  $('#btn-review-assets-continue').addEventListener('click', closeAssetReviewWorkspace);
  $$('.asset-filter').forEach(button => {
    button.addEventListener('click', () => {
      state.assetReviewFilter = button.dataset.assetFilter || 'all';
      applyAssetReviewFilter();
    });
  });
  $('#asset-review-search').addEventListener('input', event => {
    state.assetReviewQuery = event.target.value || '';
    applyAssetReviewFilter();
  });

  $('#btn-change-dest').addEventListener('click', choosePackageDestination);

  // Success modal
  $('#btn-success-done').addEventListener('click', hidePackageSuccessModal);

  $('#btn-open-folder').addEventListener('click', () => {
    if (state.lastPackagedPath) {
      window.crate.openFolder(state.lastPackagedPath);
    }
    hidePackageSuccessModal();
  });

  // Upgrade modal
  $('#btn-dismiss-upgrade').addEventListener('click', hidePackageLimitModal);

  // Settings
  $('#input-naming-template').addEventListener('input', updateSettingsNamingPreview);

  $('#input-naming-template').addEventListener('change', async () => {
    const input = $('#input-naming-template');
    const template = input.value;
    const updatedSettings = await window.crate.updateSetting('namingTemplate', template);
    state.settings = updatedSettings || state.settings;
    input.value = state.settings.namingTemplate || DEFAULT_NAMING_TEMPLATE;
    updateSettingsNamingPreview();
  });

  $('#toggle-notifications').addEventListener('change', () => {
    const checked = $('#toggle-notifications').checked;
    window.crate.updateSetting('notifications', checked);
  });

  $('#toggle-existing-assets-notifications').addEventListener('change', async () => {
    const checked = $('#toggle-existing-assets-notifications').checked;
    const settings = await window.crate.updateSetting('existingAssetsNotifications', checked);
    state.settings = settings || { ...state.settings, existingAssetsNotifications: checked };
  });

  $('#toggle-needs-save-notifications').addEventListener('change', async () => {
    const checked = $('#toggle-needs-save-notifications').checked;
    const settings = await window.crate.updateSetting('needsSaveNotifications', checked);
    state.settings = settings || { ...state.settings, needsSaveNotifications: checked };
  });

  $('#toggle-diagnostic-report').addEventListener('change', () => {
    const checked = $('#toggle-diagnostic-report').checked;
    window.crate.updateSetting('includeDiagnosticReport', checked);
    state.settings.includeDiagnosticReport = checked;
  });

  $('#toggle-package-details').addEventListener('change', () => {
    const checked = $('#toggle-package-details').checked;
    window.crate.updateSetting('showPackageDetails', checked);
    state.settings.showPackageDetails = checked;
  });

  $('#toggle-package-folders').addEventListener('change', event => {
    updatePackageOutputLayoutMode(event.target.checked);
  });

  $('#toggle-package-portable-pictures').addEventListener('change', event => {
    updatePackagePortablePictures(event.target.checked);
  });

  $('#toggle-package-review-folders').addEventListener('change', event => {
    updatePackageOutputLayoutMode(event.target.checked, { refreshReview: true });
  });

  bindPackageReviewFontControls();

  // Clear all projects
  $('#btn-clear-all').addEventListener('click', () => {
    if (state.projects.length === 0) return;
    if (!claimModalLease('modal-clear-all')) return;
    $('#modal-clear-all').classList.remove('hidden');
    setModalBackgroundState(true);
  });

  $('#btn-clear-all-cancel').addEventListener('click', () => {
    $('#modal-clear-all').classList.add('hidden');
    releaseModalLease('modal-clear-all');
    setModalBackgroundState(false);
  });

  $('#btn-clear-all-confirm').addEventListener('click', confirmClearAll);

  // Delete confirmation modal
  $('#btn-delete-cancel').addEventListener('click', () => {
    state.pendingDeleteId = null;
    $('#modal-delete-confirm').classList.add('hidden');
    releaseModalLease('modal-delete-confirm');
    setModalBackgroundState(false);
  });

  $('#btn-delete-confirm').addEventListener('click', confirmDeleteProject);

  // V2 Quick Package - Drop zone
  const dropZone = $('#v2-drop-zone');
  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('drag-over');
    });

    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('drag-over');
    });

    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('drag-over');

      const files = e.dataTransfer.files;
      if (files.length > 0) {
        await handleV2FileDrop(null, files[0]);
      }
    });
  }

  // V2 Browse button
  $('#btn-v2-browse').addEventListener('click', async () => {
    const filePath = await window.crate.v2BrowseFile();
    if (filePath) {
      await handleV2FileDrop(filePath);
    }
  });

  // V2 Results modal
  $('#btn-v2-done').addEventListener('click', () => {
    $('#modal-v2-results').classList.add('hidden');
    releaseModalLease('modal-v2-results');
    setModalBackgroundState(false);
    v2LastResult = null; // L8: release reference
  });

  $('#btn-v2-open-folder').addEventListener('click', () => {
    if (v2LastResult && v2LastResult.outputDir) {
      window.crate.openFolder(v2LastResult.outputDir);
    }
    $('#modal-v2-results').classList.add('hidden');
    releaseModalLease('modal-v2-results');
    setModalBackgroundState(false);
    v2LastResult = null; // L8: release reference
  });

  // Figma connect
  $('#btn-figma-connect').addEventListener('click', async () => {
    const token = $('#input-figma-token').value.trim();
    const connectButton = $('#btn-figma-connect');
    if (!token) {
      showToast('Please enter your Figma token');
      return;
    }

    const previousLabel = connectButton.textContent;
    setRendererActionBusy(connectButton, true, 'Connecting...', previousLabel);
    try {
      const result = await window.crate.connectFigma(token);
      if (result.success) {
        $('#input-figma-token').value = '';
        renderFigmaSettings();
        showToast('Figma connected successfully');
      } else if (result.error === 'invalid_token') {
        showToast('Figma could not verify that connection. Check it and try again.');
      } else if (result.error === 'rate_limited') {
        showToast(getFigmaConnectWaitMessage(result.retryAt));
      } else if (result.error === 'secure_storage_unavailable') {
        showToast('Crate could not protect that connection on this Mac. Unlock your Mac and try again.');
      } else {
        showToast('Crate could not reach Figma. Nothing was saved.');
      }
    } catch (error) {
      logRendererError('Figma connection failed', error);
      showToast('Crate could not reach Figma. Nothing was saved.');
    } finally {
      setRendererActionBusy(connectButton, false, 'Connecting...', previousLabel);
    }
  });

  // Figma disconnect
  $('#btn-figma-disconnect').addEventListener('click', async () => {
    const result = await window.crate.disconnectFigma();
    if (result.success) {
      renderFigmaSettings();
      showToast('Figma disconnected');
    }
  });

  // Figma section toggle on new project form
  const figmaToggle = $('#figma-section-toggle');
  if (figmaToggle) {
    figmaToggle.addEventListener('click', () => {
      setFigmaSectionExpanded(!state.figmaSectionExpanded);
    });
  }

  // Per-project Edit Figma Link modal
  const editCancel = $('#btn-edit-figma-cancel');
  if (editCancel) {
    editCancel.addEventListener('click', closeEditFigmaLinkModal);
  }
  const editSave = $('#btn-edit-figma-save');
  if (editSave) {
    editSave.addEventListener('click', saveEditFigmaLinkModal);
  }
  const editRemove = $('#btn-edit-figma-remove');
  if (editRemove) {
    editRemove.addEventListener('click', removeEditFigmaLinkModal);
  }

  // Figma scan now
  $('#btn-figma-scan-now').addEventListener('click', async () => {
    if (state.figmaScanInFlight) return;

    setFigmaScanButtonLoading(true);
    updateFigmaScanStatus({ phase: 'started', timestamp: Date.now(), source: 'manual' });
    let ownedScan = false;

    try {
      const result = await window.crate.figmaScanNow();
      ownedScan = !!(result && result.triggered > 0);
      if (result.triggered === 0) {
        if (result.inFlight || result.skipped > 0) {
          updateFigmaScanStatus({
            phase: 'manual-noop',
            message: 'Figma scan already in progress',
          });
        } else {
          updateFigmaScanStatus({
            phase: 'manual-noop',
            message: 'No active projects to scan',
          });
        }
      }
    } catch (e) {
      ownedScan = true;
      updateFigmaScanStatus({
        errors: ['Figma scan could not finish. Try again.'],
        timestamp: Date.now(),
      });
    } finally {
      if (ownedScan) {
        for (const projectId of Object.keys(state.figmaProjectScansInFlight || {})) {
          if (!figmaInlineScanOwners.has(projectId)) setFigmaProjectScanInFlight(projectId, false);
        }
      }
      setFigmaScanButtonLoading(false);
      state.figmaScanStartedAt = null;
    }
  });

}

// ===== Edit Figma Link Modal (per-project) =====
function openEditFigmaLinkModal(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  const modal = $('#modal-edit-figma-link');
  if (!project || !modal) return false;
  const lease = claimModalLease('modal-edit-figma-link');
  if (!lease) return false;
  state.editFigmaProjectId = projectId;
  // A new opening never inherits an earlier Save's busy state.
  resetFigmaLinkSaveBusy();

  const urlInput = $('#edit-figma-url');
  const scopeInput = $('#edit-figma-scope');
  const errorEl = $('#edit-figma-error');
  const removeButton = $('#btn-edit-figma-remove');

  if (urlInput) urlInput.value = '';
  if (scopeInput) {
    const scope = project.figmaScopeMode === 'entire-file' ? 'entire-file' : 'current-page';
    scopeInput.value = scope;
  }
  if (removeButton) {
    const hasLink = Array.isArray(project.figmaTrackedFiles) && project.figmaTrackedFiles.length > 0;
    removeButton.classList.toggle('hidden', !hasLink);
  }
  if (errorEl) {
    errorEl.style.display = 'none';
    errorEl.textContent = '';
  }

  // Capture the triggering control before focusing the URL input. The
  // source-bound dialog controller consumes this marker when it observes opening.
  modal._crateOpener = document.activeElement;
  modal.classList.remove('hidden');
  setModalBackgroundState(true);
  if (urlInput) urlInput.focus();
  return true;
}

function closeEditFigmaLinkModal() {
  state.editFigmaProjectId = null;
  $('#modal-edit-figma-link').classList.add('hidden');
  releaseModalLease('modal-edit-figma-link');
  setModalBackgroundState(false);
}

// The Edit Figma Link Save button while main checks the link: disabled and
// aria-busy, in the active style with a spinner (plan PR-5.4).
function setFigmaLinkSaveBusy(button, busy, busyLabel = 'Checking Figma link\u2026') {
  if (!button) return;
  if (busy) {
    if (button.dataset) button.dataset.figmaIdleLabel = button.textContent;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (button.classList && typeof button.classList.add === 'function') button.classList.add('is-figma-checking');
    button.textContent = busyLabel;
    return;
  }
  button.disabled = false;
  button.setAttribute('aria-busy', 'false');
  if (button.classList && typeof button.classList.remove === 'function') button.classList.remove('is-figma-checking');
  const idleLabel = button.dataset && button.dataset.figmaIdleLabel;
  button.textContent = idleLabel || 'Save';
  if (button.dataset) delete button.dataset.figmaIdleLabel;
}

// The Save request that owns the busy state, scoped to one opening of the
// modal: a reopened modal never shows an older request's busy state
// (PR-5 fix round 1, Bryant D-save).
let figmaLinkSaveOwner = null;

function resetFigmaLinkSaveBusy() {
  figmaLinkSaveOwner = null;
  const saveButton = $('#btn-edit-figma-save');
  if (saveButton && typeof saveButton.getAttribute === 'function' && saveButton.getAttribute('aria-busy') === 'true') {
    setFigmaLinkSaveBusy(saveButton, false);
  }
}

async function persistFigmaLinkEdit(payload, successMessage) {
  const projectId = state.editFigmaProjectId;
  if (!projectId) return false;
  const editModalSessionId = activeModalLease?.id === 'modal-edit-figma-link'
    ? activeModalLease.sessionId
    : null;
  const editModalSelectionEpoch = projectSelectionEpoch;
  const isCurrentEditModal = () => (
    editModalSessionId !== null &&
    state.editFigmaProjectId === projectId &&
    projectSelectionEpoch === editModalSelectionEpoch &&
    isCurrentModalLease('modal-edit-figma-link', editModalSessionId)
  );
  if (!isCurrentEditModal()) return false;

  const errorEl = $('#edit-figma-error');
  const saveButton = $('#btn-edit-figma-save');
  // One request per opening of the modal.
  if (figmaLinkSaveOwner && figmaLinkSaveOwner.sessionId === editModalSessionId) return false;
  const owner = { sessionId: editModalSessionId };
  figmaLinkSaveOwner = owner;
  setFigmaLinkSaveBusy(saveButton, true, payload && payload.action === 'remove' ? 'Saving\u2026' : 'Checking Figma link\u2026');
  // The button stays busy until this request is fully handled, including the
  // project refresh before the modal closes (Neon low 6).
  try {
    const result = await window.crate.setProjectFigmaLink(projectId, payload);

    if (!result || !result.success) {
      if (isCurrentEditModal() && errorEl) {
        errorEl.textContent = getFigmaLinkErrorMessage(result && result.error) || 'Failed to save Figma link.';
        errorEl.style.display = 'block';
      }
      return false;
    }

    if (!isCurrentEditModal()) return false;
    const projects = await getAccountCurrentProjects();
    if (!isCurrentEditModal()) return false;
    state.projects = projects;
    closeEditFigmaLinkModal();
    renderFiles();
    renderProjects();
    showToast(successMessage);
    return true;
  } finally {
    // Only the owner clears it; a reopened modal already started clean.
    if (figmaLinkSaveOwner === owner) {
      figmaLinkSaveOwner = null;
      setFigmaLinkSaveBusy(saveButton, false);
    }
  }
}

async function saveEditFigmaLinkModal() {
  const projectId = state.editFigmaProjectId;
  if (!projectId) return;

  const urlInput = $('#edit-figma-url');
  const scopeInput = $('#edit-figma-scope');
  const errorEl = $('#edit-figma-error');

  const rawUrl = urlInput ? urlInput.value.trim() : '';
  const scopeMode = scopeInput ? scopeInput.value : 'current-page';

  if (rawUrl && !isValidFigmaUrl(rawUrl)) {
    if (errorEl) {
      errorEl.textContent = "That doesn't look like a Figma file URL.";
      errorEl.style.display = 'block';
    }
    return;
  }

  const payload = rawUrl
    ? { action: 'replace', url: rawUrl, scopeMode }
    : { action: 'preserve', scopeMode };
  return persistFigmaLinkEdit(payload, rawUrl ? 'Figma link updated' : 'Figma settings updated');
}

async function removeEditFigmaLinkModal() {
  const scopeInput = $('#edit-figma-scope');
  const scopeMode = scopeInput ? scopeInput.value : 'current-page';
  return persistFigmaLinkEdit({ action: 'remove', scopeMode }, 'Figma link removed');
}

// ===== Tab State Helper =====
const isFilesTabActive = () => {
  const tab = document.querySelector("#tab-current-project");
  return tab && tab.classList.contains("active");
};

function setFigmaScanButtonLoading(isLoading) {
  const button = $('#btn-figma-scan-now');
  if (!button) return;
  state.figmaScanInFlight = isLoading;
  button.disabled = isLoading;
  button.setAttribute('aria-busy', isLoading ? 'true' : 'false');
  button.textContent = isLoading ? 'Scanning...' : 'Scan Now';
}

function applyProjectRefresh(projects, refreshGeneration, projectIds, projectListRead) {
  if (
    refreshGeneration !== projectRefreshGeneration ||
    !projectListReadIsCurrent(projectListRead)
  ) return false;
  if (state.selectedProjectId && projectIds.has(state.selectedProjectId)) {
    // Retire both cached and in-flight workspace facts before rendering new
    // inventory. The next Current Project visit obtains a fresh projection.
    assetWorkspaceRequestId += 1;
    assetWorkspaceProjectSnapshot = null;
  }
  state.projects = Array.isArray(projects) ? projects : [];
  reconcileCurrentAssetReviewBatchControls();
  if (isTabActive('projects')) renderProjects();
  if (state.selectedProjectId && projectIds.has(state.selectedProjectId) && isTabActive('current-project')) {
    renderFiles();
  }
  return true;
}

function isProjectSummaryValueEqual(a, b, depth = 0) {
  if (a === b) return true;
  if (depth > 16 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const len = a.length;
    if (len !== b.length) return false;
    for (let i = 0; i < len; i += 1) {
      if (!isProjectSummaryValueEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  let aCount = 0;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    aCount += 1;
    if (!Object.prototype.hasOwnProperty.call(b, key) || !isProjectSummaryValueEqual(a[key], b[key], depth + 1)) {
      return false;
    }
  }
  let bCount = 0;
  for (const key in b) {
    if (Object.prototype.hasOwnProperty.call(b, key)) bCount += 1;
  }
  return aCount === bCount;
}

function refreshProjectState(projectId, { fileEvent = false, revisioned = false } = {}) {
  if (projectRefreshInFlight) {
    // A targeted read cannot cover another project or another workspace epoch.
    // A distinct revision requires a follow-up even if it arrived in the same turn.
    const sameWorkspace =
      projectRefreshInFlight.projectListRead === projectListReadEpoch &&
      projectRefreshInFlight.accountEpoch === accountWorkspaceEpoch;
    const coversProject =
      sameWorkspace &&
      (!projectRefreshInFlight.singleId || (fileEvent && projectRefreshInFlight.singleId === projectId));
    if (coversProject && !revisioned && projectRefreshInFlight.sameTurn) {
      if (projectId) projectRefreshInFlight.projectIds.add(projectId);
      return projectRefreshInFlight;
    }
    // A later update may postdate the read in flight: one more read follows
    // it, and every caller in the same workspace epoch that joins meanwhile
    // gets that read's result, so a newer state (a Figma "Changed") is never
    // left behind and obsolete follow-ups never swallow a new account's refresh.
    if (projectId) pendingProjectRefreshIds.add(projectId);
    const followUpCurrent =
      projectRefreshFollowUp &&
      projectRefreshFollowUp.projectListRead === projectListReadEpoch &&
      projectRefreshFollowUp.accountEpoch === accountWorkspaceEpoch;
    if (!followUpCurrent) {
      const followUpEpoch = projectListReadEpoch;
      const followUpAccountEpoch = accountWorkspaceEpoch;
      const waitFor = projectRefreshInFlight;
      let followUp;
      followUp = waitFor.then(() => {
        const filesOnly = followUp.filesOnly;
        if (projectRefreshFollowUp === followUp) projectRefreshFollowUp = null;
        if (
          followUpEpoch !== projectListReadEpoch ||
          followUpAccountEpoch !== accountWorkspaceEpoch ||
          accountStatus.canUseWorkspace === false
        ) return false;
        return refreshProjectState(undefined, { fileEvent: filesOnly });
      });
      followUp.filesOnly = fileEvent;
      followUp.projectListRead = followUpEpoch;
      followUp.accountEpoch = followUpAccountEpoch;
      projectRefreshFollowUp = followUp;
    } else if (!fileEvent) {
      projectRefreshFollowUp.filesOnly = false;
    }
    return projectRefreshFollowUp;
  }

  const refreshGeneration = ++projectRefreshGeneration;
  const projectListRead = projectListReadEpoch;
  const refreshAccountEpoch = accountWorkspaceEpoch;
  const projectIds = new Set(pendingProjectRefreshIds);
  pendingProjectRefreshIds = new Set();
  if (projectId) projectIds.add(projectId);
  const [targetId] = projectIds;
  const singleId = fileEvent && projectIds.size === 1 && typeof window.crate.getProject === 'function' &&
    state.projects.some(project => project?.id === targetId) ? targetId : null;
  let readResult;
  try {
    readResult = singleId ? window.crate.getProject(singleId) : readProjectSummaries();
  } catch (error) {
    readResult = Promise.reject(error);
  }
  let inFlight;
  inFlight = Promise.resolve(readResult)
    .then(result => {
      let projects = result;
      if (singleId) {
        // Merge at publication time without resurrecting a removed project.
        if (result && result.id !== singleId) throw new Error('project_id_mismatch');
        projects = result
          ? state.projects.map(item => item?.id === singleId ? result : item)
          : state.projects.filter(item => item?.id !== singleId);
      } else if (
        Array.isArray(result) &&
        projectIds.size > 0 &&
        state.selectedProjectId &&
        !projectIds.has(state.selectedProjectId) &&
        Array.isArray(state.projects) &&
        state.projects.length > 0
      ) {
        // Preserve the selected project's object reference across summary refreshes
        // for unrelated projects (such as hidden updates coalesced on reveal) so
        // authoritative Review Assets receipts and in-flight workspace renders stay
        // valid unless the selected project itself actually changed.
        const selectedId = state.selectedProjectId;
        const prevSelected = state.projects.find(existing => existing && existing.id === selectedId);
        if (prevSelected) {
          projects = result.map(item => {
            if (!item || item.id !== selectedId) return item;
            const quickMatch =
              prevSelected.status === item.status &&
              prevSelected.name === item.name &&
              prevSelected.packagedAt === item.packagedAt &&
              (Array.isArray(prevSelected.files) ? prevSelected.files.length : 0) === (Array.isArray(item.files) ? item.files.length : 0) &&
              (Array.isArray(prevSelected.pendingFiles) ? prevSelected.pendingFiles.length : 0) === (Array.isArray(item.pendingFiles) ? item.pendingFiles.length : 0) &&
              (Array.isArray(prevSelected.excludedAssetKeys) ? prevSelected.excludedAssetKeys.length : 0) === (Array.isArray(item.excludedAssetKeys) ? item.excludedAssetKeys.length : 0);
            if (quickMatch && isProjectSummaryValueEqual(prevSelected, item)) return prevSelected;
            projectIds.add(selectedId);
            return item;
          });
        }
      }
      return applyProjectRefresh(projects, refreshGeneration, projectIds, projectListRead);
    })
    .catch(error => logRendererError('project state refresh failed', error))
    .finally(() => {
      if (projectRefreshInFlight === inFlight) projectRefreshInFlight = null;
    });
  projectRefreshInFlight = inFlight;
  inFlight.singleId = singleId;
  inFlight.projectIds = projectIds;
  inFlight.projectListRead = projectListRead;
  inFlight.accountEpoch = refreshAccountEpoch;
  inFlight.sameTurn = true;
  Promise.resolve().then(() => { inFlight.sameTurn = false; });
  return inFlight;
}

// ===== Main Process Listeners =====
function setupMainProcessListeners() {
  window.crate.onExistingAssetsReview?.(async (data) => {
    if (!data || typeof data.projectId !== 'string' || !accountStatus.canUseWorkspace) return;
    // Preserve unrelated work and an in-flight decision; an idle Existing Assets
    // dialog may be replaced through the common same/cross-project cleanup path.
    const canNavigate = () => !activeAddFilesOperation && (!hasModalInteraction() || (
      activeModalLease?.id === 'modal-existing-assets' && !existingAssetsDecisionRequest &&
      getVisibleBlockingModalIds().every(id => id === 'modal-existing-assets')
    ));
    if (!canNavigate()) return;
    const read = captureProjectListRead();
    const intent = ++projectSelectionIntentEpoch;
    const tabIntent = tabNavigationEpoch;
    try {
      const projects = await getAccountCurrentProjects();
      if (!projectListReadIsCurrent(read) || intent !== projectSelectionIntentEpoch ||
          tabIntent !== tabNavigationEpoch || !canNavigate()) return;
      const project = projects.find(item => item.id === data.projectId);
      if (!project || project.assetBaseline?.status !== 'decision-required' ||
          project.assetBaseline.establishedAt !== data.establishedAt) return;
      state.projects = projects;
      setSelectedProject(project.id, { invalidate: true, restoreFocus: false });
      const selectionIntent = projectSelectionIntentEpoch;
      await switchTab('current-project', { isCurrent: () => selectionIntent === projectSelectionIntentEpoch });
    } catch (_) {
      // Stale account/project navigation leaves the current interaction intact.
    }
  });
  window.crate.onNeedsSaveReview?.(async (data) => {
    if (!data || typeof data.projectId !== 'string' || !accountStatus.canUseWorkspace) return;
    // A notice click opens Review Assets for its project, but never takes over
    // an add-files operation or an open dialog, and never changes any row.
    const canNavigate = () => !activeAddFilesOperation && !hasModalInteraction();
    if (!canNavigate()) return;
    const read = captureProjectListRead();
    const intent = ++projectSelectionIntentEpoch;
    const tabIntent = tabNavigationEpoch;
    try {
      const projects = await getAccountCurrentProjects();
      if (!projectListReadIsCurrent(read) || intent !== projectSelectionIntentEpoch ||
          tabIntent !== tabNavigationEpoch || !canNavigate()) return;
      const project = projects.find(item => item.id === data.projectId);
      if (!project || !getNeedsSaveFiles(getVisiblePendingAssetEntries(project).map(entry => entry.rawFile)).length) return;
      state.projects = projects;
      setSelectedProject(project.id, { invalidate: true, restoreFocus: false });
      const selectionIntent = projectSelectionIntentEpoch;
      const isCurrent = () => selectionIntent === projectSelectionIntentEpoch;
      const navigation = switchTab('current-project', { isCurrent });
      const navigationEpoch = tabNavigationEpoch;
      await navigation;
      // Anything may have changed while the project rendered: a newer tab or
      // project choice, the account, a dialog, or the last Needs Save row saving.
      const current = state.projects.find(item => item.id === project.id);
      if (!isCurrent() || navigationEpoch !== tabNavigationEpoch || state.selectedProjectId !== project.id ||
          !accountStatus.canUseWorkspace || !canNavigate() || !current ||
          !getNeedsSaveFiles(getVisiblePendingAssetEntries(current).map(entry => entry.rawFile)).length) return;
      openAssetReviewWorkspace();
    } catch (_) {
      // Stale account/project navigation leaves the current interaction intact.
    }
  });
  if (mainProcessListenersBound) return;
  if (!window.crate) {
    logRendererError('preload bridge unavailable for main-process listeners', 'window.crate missing');
    return;
  }
  mainProcessListenersBound = true;
  setupWindowActivityListeners();

  const captureProjectListRead = () => projectListReadEpoch;

  // Electron sends the two halves in separate turns, sometimes even
  // after the first read resolves. Legacy events carry no revision.
  function onFileState({ projectId, revision }) {
    const revisioned = Number.isSafeInteger(revision) && revision > 0;
    if (!revisioned) {
      if (isDocumentHidden()) {
        queueDeferredHiddenRefresh(projectId, { fileEvent: true, revisioned: false });
        return;
      }
      refreshProjectState(projectId, { fileEvent: true });
      return;
    }
    // Main may restart its revision sequence on an account transition.
    const last = fileRefreshRevisions.get(projectId);
    if (last && last.accountRevision === accountStatus.revision && last.revision >= revision) return;
    if (isDocumentHidden()) {
      queueDeferredHiddenRefresh(projectId, { fileEvent: true, revisioned: true, revision });
      return;
    }
    const entry = { accountRevision: accountStatus.revision, revision };
    fileRefreshRevisions.set(projectId, entry);
    refreshProjectState(projectId, { fileEvent: true, revisioned }).then(applied => {
      if (!applied && fileRefreshRevisions.get(projectId) === entry) fileRefreshRevisions.delete(projectId);
    });
  }
  window.crate.onFilesUpdated(onFileState);
  window.crate.onPendingFilesUpdated(onFileState);

  // Project updated (e.g. from notification action)
  window.crate.onProjectUpdated((data) => {
    if (isDocumentHidden()) {
      queueDeferredHiddenRefresh(data && data.projectId, { fileEvent: false, revisioned: false });
      return;
    }
    refreshProjectState(data.projectId);
  });

  // Notification-triggered packaging still requires the same authoritative review.
  window.crate.onPackageTrigger(async (data) => {
    if (hasModalInteraction() || notificationPackageTriggerInFlight) return;
    const triggerId = ++notificationPackageTriggerId;
    notificationPackageTriggerInFlight = true;
    const projectListRead = captureProjectListRead();
    const notificationInitialProjectId = state.selectedProjectId;
    const notificationInitialSelectionEpoch = projectSelectionEpoch;
    const notificationInitialSelectionIntentEpoch = projectSelectionIntentEpoch;
    try {
      const projectRefreshApplied = await refreshProjectState(data.projectId);
      // refreshProjectState intentionally resolves even when its read was
      // fenced.  Do not inspect the cached project snapshot until the read
      // epoch is still current, or a stale notification can select an old
      // project before the later guard runs.
      // A notification can also join a refresh that began under an older
      // epoch, so the promise result must confirm that this read applied.
      if (projectRefreshApplied !== true || !projectListReadIsCurrent(projectListRead)) return;
      const projects = state.projects;
      const project = projects.find(candidate => candidate && candidate.id === data.projectId);
      // Validate the notification target before changing selection.  A late
      // notification for a deleted project must not clear a valid workspace.
      if (!project) return;
      if (
        state.selectedProjectId !== notificationInitialProjectId ||
        projectSelectionEpoch !== notificationInitialSelectionEpoch ||
        projectSelectionIntentEpoch !== notificationInitialSelectionIntentEpoch
      ) return;
      setSelectedProject(data.projectId);
      const notificationSelectionEpoch = projectSelectionEpoch;
      if (
        triggerId !== notificationPackageTriggerId ||
        !projectListReadIsCurrent(projectListRead) ||
        state.selectedProjectId !== data.projectId ||
        projectSelectionEpoch !== notificationSelectionEpoch ||
        hasModalInteraction()
      ) return;
      if (project.assetBaseline && project.assetBaseline.status === 'decision-required') {
        // Correction 1 (F1): Package continues when the prompt is not shown
        // (showPackageModal claims its own modal lease).
        if (await showExistingAssetsDecisionModal(project)) return;
        if (
          triggerId !== notificationPackageTriggerId ||
          state.selectedProjectId !== data.projectId ||
          projectSelectionEpoch !== notificationSelectionEpoch
        ) return;
      }
      await showPackageModal();
    } finally {
      if (triggerId === notificationPackageTriggerId) notificationPackageTriggerInFlight = false;
    }
  });

  // Figma auth error notification
  window.crate.onFigmaAuthError((data) => {
    if (data && typeof data.projectId === 'string') {
      clearFigmaScanProgressRow(data.projectId);
      setFigmaProjectScanInFlight(data.projectId, false);
    }
    showToast(data.error || 'Figma token expired — reconnect in Settings');
    renderFigmaSettings();
  });

  window.crate.onFigmaScanStarted((data) => {
    if (data && typeof data.projectId === 'string') setFigmaProjectScanInFlight(data.projectId, true);
    // Manual scans announce immediately; the matching bridge event should not
    // cause a second polite announcement for the same start.
    if (state.figmaScanInFlight && state.figmaScanStartedAt) return;
    updateFigmaScanStatus({ ...data, phase: 'started' });
  });

  // Figma scan complete notification
  window.crate.onFigmaScanComplete((data) => {
    state.figmaScanStartedAt = null;
    // The scan is over: its reading or import line goes at once, without
    // waiting for the throttled "idle" (a wait for Figma stays).
    if (data && typeof data.projectId === 'string') {
      clearFigmaScanProgressRow(data.projectId, { keepWaiting: true });
      setFigmaProjectScanInFlight(data.projectId, false);
    }
    const displayWarning = getFigmaWarningDisplayText(data.warning, data.retryAt);
    if (displayWarning) {
      state.lastFigmaWarning = displayWarning;
    } else {
      state.lastFigmaWarning = null;
    }
    // Update scan status line
    updateFigmaScanStatus(data);
    // A scan can discover that the token cannot read /meta; refresh the hint.
    if (!$('#figma-connected')?.classList?.contains('hidden')) {
      renderFigmaSettings().catch((e) => logRendererError('Figma settings refresh failed', e));
    }
  });

  // Figma scan progress (counts only), at most once a second per project.
  if (typeof window.crate.onFigmaScanProgress === 'function') {
    window.crate.onFigmaScanProgress((data) => {
      applyFigmaScanProgress(data);
    });
  }

  // Figma scan error notification
  window.crate.onFigmaScanError((data) => {
    state.figmaScanStartedAt = null;
    if (data && typeof data.projectId === 'string') {
      clearFigmaScanProgressRow(data.projectId, { keepWaiting: true });
      setFigmaProjectScanInFlight(data.projectId, false);
    }
    updateFigmaScanStatus({
      errors: [data.error || 'Unknown error'],
      timestamp: Date.now(),
    });
  });
}

// ===== Figma Scan Progress =====
// A paused project may have no further events to redraw a finished wait.
// Long waits can exceed the browser's maximum signed 32-bit timer delay.
function scheduleFigmaWaitExpiry(projectId, progress) {
  if (state.figmaScanProgress[projectId] !== progress) return;
  const remaining = progress.retryAt - Date.now();
  if (remaining <= 0) return clearFigmaScanProgressRow(projectId);
  progress.timer = setTimeout(() => scheduleFigmaWaitExpiry(projectId, progress), Math.min(remaining, 2 ** 31 - 1));
  progress.timer?.unref?.();
}

function applyFigmaScanProgress(data) {
  if (!data || typeof data.projectId !== 'string' || !data.projectId) return;
  if (data.phase === 'idle') return clearFigmaScanProgressRow(data.projectId);
  if (['reading', 'links', 'importing', 'exporting', 'transferring', 'waiting'].includes(data.phase)) {
    const previous = state.figmaScanProgress[data.projectId];
    if (previous?.timer != null) clearTimeout(previous.timer);
    const progress = {
      phase: data.phase,
      current: Number.isSafeInteger(data.current) ? data.current : null,
      total: Number.isSafeInteger(data.total) ? data.total : null,
      retryAt: Number.isSafeInteger(data.retryAt) ? data.retryAt : null,
    };
    state.figmaScanProgress[data.projectId] = progress;
    if (progress.phase === 'waiting') scheduleFigmaWaitExpiry(data.projectId, progress);
  } else {
    return;
  }
  updateFigmaScanProgressRows(data.projectId);
}

function clearFigmaScanProgressRow(projectId, { keepWaiting = false } = {}) {
  const progress = state.figmaScanProgress[projectId];
  // A concurrent scan ending does not end Package's transfers. Their
  // owner sends idle on completion, failure or cancellation.
  if (!progress || (keepWaiting && ['waiting', 'exporting', 'transferring'].includes(progress.phase))) return;
  if (progress.timer != null) clearTimeout(progress.timer);
  delete state.figmaScanProgress[projectId];
  updateFigmaScanProgressRows(projectId);
}

function updateFigmaScanProgressRows(projectId) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  if (isDocumentHidden()) {
    if (typeof projectId === 'string' && projectId) deferredHiddenFigmaProgressIds.add(projectId);
    return;
  }
  const text = getFigmaScanProgressText(state.figmaScanProgress[projectId]);
  for (const line of document.querySelectorAll('.figma-scan-progress')) {
    if (line && typeof line.getAttribute === 'function' && line.getAttribute('data-project-id') === projectId) {
      line.textContent = text;
    }
  }
}

function isFigmaProjectScanInFlight(projectId) {
  return !!(projectId && state.figmaProjectScansInFlight && state.figmaProjectScansInFlight[projectId] === true);
}

function setFigmaProjectScanInFlight(projectId, inFlight) {
  if (!projectId || typeof projectId !== 'string') return;
  if (!state.figmaProjectScansInFlight) state.figmaProjectScansInFlight = {};
  if (inFlight) {
    state.figmaProjectScansInFlight[projectId] = true;
  } else {
    delete state.figmaProjectScansInFlight[projectId];
  }
  syncFigmaScanTriggerButtons(projectId);
}

function syncFigmaScanTriggerButtons(projectId) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const busy = isFigmaProjectScanInFlight(projectId);
  for (const button of document.querySelectorAll('.figma-scan-trigger')) {
    if (!button || typeof button.getAttribute !== 'function') continue;
    if (button.getAttribute('data-project-id') !== projectId) continue;
    const idleLabel = button.getAttribute('data-idle-label') || button.textContent || 'Changed';
    button.disabled = busy;
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (button.classList && typeof button.classList.toggle === 'function') {
      button.classList.toggle('is-checking', busy);
    }
    button.textContent = busy ? 'Checking…' : idleLabel;
  }
}

// ===== Figma Scan Status =====
function updateFigmaScanStatus(data) {
  const el = $('#figma-scan-status');
  if (!el) return;

  const time = data.timestamp ? new Date(data.timestamp).toLocaleTimeString() : 'just now';
  if (data.phase === 'manual-noop') {
    el.style.color = '#9ca3af';
    el.textContent = data.message || '';
    return;
  }
  if (data.phase === 'started') {
    state.figmaScanStartedAt = data.timestamp || Date.now();
    el.style.color = '#60a5fa';
    el.textContent = `Scan started (${time})...`;
    return;
  }

  const warning = getFigmaWarningDisplayText(data.warning, data.retryAt);
  const errors = data.errors || [];
  const candidateSummary = formatFigmaCandidateDiagnostics(data.candidateDiagnostics);
  const candidateSuffix = candidateSummary ? ` ${candidateSummary}` : '';
  if (warning) {
    el.style.color = '#f59e0b';
    el.textContent = `Last scan (${time}): ${data.filesFound || 0} files, ${data.assetsFound || 0} assets — ${warning}${candidateSuffix}`;
  } else if (errors.length > 0) {
    el.style.color = '#f59e0b';
    el.textContent = `Last scan (${time}): ${data.filesFound || 0} files, ${data.assetsFound || 0} assets — ${errors[0]}${candidateSuffix}`;
  } else {
    el.style.color = '#9ca3af';
    el.textContent = `Scan completed (${time}): ${data.filesFound || 0} files, ${data.assetsFound || 0} assets, ${data.addedCount || 0} new${candidateSuffix}`;
  }
}

function countFrom(summary, group, key) {
  const values = summary && summary[group];
  const count = values && Number.isFinite(values[key]) ? values[key] : 0;
  return count;
}

function formatFigmaCandidateDiagnostics(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const candidateCount = Number.isFinite(summary.candidateCount) ? summary.candidateCount : 0;
  if (candidateCount <= 0) return '';

  const metadataFailed = countFrom(summary, 'metadataStatusCounts', 'failed');
  const metadataSucceeded = countFrom(summary, 'metadataStatusCounts', 'success');
  const fileFetchFailed = countFrom(summary, 'fileFetchStatusCounts', 'failed');
  const fileFetchSucceeded = countFrom(summary, 'fileFetchStatusCounts', 'success');
  const withPageOrNode = summary.parsedScopeCounts && Number.isFinite(summary.parsedScopeCounts.withPageOrNode)
    ? summary.parsedScopeCounts.withPageOrNode
    : 0;
  const sourceParts = summary.candidateSourceCounts && typeof summary.candidateSourceCounts === 'object'
    ? Object.entries(summary.candidateSourceCounts)
      .filter(([, count]) => Number.isFinite(count) && count > 0)
      .map(([source, count]) => `${String(source).replace(/[^\w:.-]/g, '_').slice(0, 40)} ${count}`)
      .slice(0, 4)
    : [];
  const safeCountParts = (counts) => counts && typeof counts === 'object'
    ? Object.entries(counts)
      .filter(([, count]) => Number.isFinite(count) && count > 0)
      .map(([reason, count]) => `${String(reason).replace(/[^\w:.-]/g, '_').slice(0, 40)} ${count}`)
      .slice(0, 4)
    : [];
  const metadataReasonParts = safeCountParts(summary.metadataFailureReasonCounts);
  const fileFetchReasonParts = safeCountParts(summary.fileFetchFailureReasonCounts);
  const assetFetchSucceeded = countFrom(summary, 'assetFetchStatusCounts', 'success');
  const assetFetchFailed = countFrom(summary, 'assetFetchStatusCounts', 'failed');
  const assetFetchReasonParts = safeCountParts(summary.assetFetchFailureReasonCounts);
  const sizeLimitDeclared = countFrom(summary, 'fileFetchSizeLimitSourceCounts', 'declared');
  const sizeLimitRead = countFrom(summary, 'fileFetchSizeLimitSourceCounts', 'read');
  const declaredSizeParts = safeCountParts(summary.fileFetchDeclaredSizeCounts);
  const compressedCount = countFrom(summary, 'fileFetchCompressionCounts', 'compressed');
  const uncompressedCount = countFrom(summary, 'fileFetchCompressionCounts', 'uncompressed');

  const parts = [`Figma candidate check: ${candidateCount} candidate${candidateCount === 1 ? '' : 's'}`];
  if (sourceParts.length > 0) parts.push(`sources ${sourceParts.join(', ')}`);
  parts.push(`page/node parsed ${withPageOrNode}`);
  parts.push(`metadata ok ${metadataSucceeded}/failed ${metadataFailed}`);
  if (metadataReasonParts.length > 0) parts.push(`metadata reasons ${metadataReasonParts.join(', ')}`);
  parts.push(`file ok ${fileFetchSucceeded}/failed ${fileFetchFailed}`);
  if (fileFetchReasonParts.length > 0) parts.push(`file reasons ${fileFetchReasonParts.join(', ')}`);
  if (sizeLimitDeclared + sizeLimitRead > 0) {
    parts.push(`size limit on declared length ${sizeLimitDeclared}/bytes read ${sizeLimitRead}`);
    if (declaredSizeParts.length > 0) parts.push(`declared size ${declaredSizeParts.join(', ')}`);
    parts.push(`compressed ${compressedCount}/uncompressed ${uncompressedCount}`);
  }
  if (assetFetchSucceeded + assetFetchFailed > 0) parts.push(`images ok ${assetFetchSucceeded}/failed ${assetFetchFailed}`);
  if (assetFetchReasonParts.length > 0) parts.push(`image reasons ${assetFetchReasonParts.join(', ')}`);
  const versionSourceParts = safeCountParts(summary.versionSourceCounts);
  if (versionSourceParts.length > 0) parts.push(`version source ${versionSourceParts.join(', ')}`);
  const readDecisionParts = safeCountParts(summary.readDecisionCounts);
  if (readDecisionParts.length > 0) parts.push(`reads ${readDecisionParts.join(', ')}`);
  return `(${parts.join('; ')})`;
}

// ===== Toast =====
function showToast(message) {
  let toast = $('#toast-message');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast-message';
    Object.assign(toast.style, {
      position: 'fixed',
      bottom: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      background: '#1f2937',
      color: '#fff',
      padding: '10px 18px',
      borderRadius: '8px',
      fontSize: '12px',
      zIndex: '9999',
      opacity: '0',
      transition: 'opacity 0.3s ease',
      pointerEvents: 'none',
      maxWidth: '90%',
      textAlign: 'center'
    });
    document.body.appendChild(toast);
  }
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.setAttribute('aria-atomic', 'true');
  toast.textContent = message;
  toast.style.opacity = '1';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, 3000);
}

// ===== V2 Results Modal =====
let v2LastResult = null;

function showV2Results(result) {
  if (!claimModalLease('modal-v2-results')) return false;
  v2LastResult = result;

  const masterName = result.masterFile.split('/').pop();
  $('#v2-result-subtitle').textContent = masterName;

  // Stats
  const statsEl = $('#v2-result-stats');
  statsEl.innerHTML = `
    <div class="v2-result-stat">
      <span class="v2-result-stat-label">Assets found</span>
      <span class="v2-result-stat-value">${result.assetsFound}</span>
    </div>
    <div class="v2-result-stat">
      <span class="v2-result-stat-label">Assets copied</span>
      <span class="v2-result-stat-value">${result.assetsCopied}</span>
    </div>
  `;

  // Missing assets
  const missingEl = $('#v2-result-missing');
  if (result.assetsMissing && result.assetsMissing.length > 0) {
    missingEl.innerHTML = `
      <div class="v2-result-missing-header">\u26A0 Missing Assets</div>
      <div class="v2-result-missing-list">
        ${result.assetsMissing.map(m => `<div class="v2-result-missing-item" title="${escapeHtml(m.path)}">${escapeHtml(m.path.split('/').pop())}</div>`).join('')}
      </div>
    `;
  } else {
    missingEl.innerHTML = '';
  }
  // Quick Package never copies font files (no review step for the font gate).
  const skippedFonts = Array.isArray(result.fontsNotIncluded) ? result.fontsNotIncluded : [];
  if (skippedFonts.length > 0) {
    missingEl.insertAdjacentHTML('beforeend', `
      <div class="v2-result-missing-header">Fonts not included</div>
      <p class="v2-result-font-note">Quick Package doesn't include font files. Use a Crate project and Package Review to add fonts.</p>
      <div class="v2-result-missing-list">
        ${skippedFonts.map(font => `<div class="v2-result-missing-item">${escapeHtml(String(font?.name || 'Font file'))}</div>`).join('')}
      </div>
    `);
  }

  $('#modal-v2-results').classList.remove('hidden');
  setModalBackgroundState(true);
  return true;
}

let v2PackageInFlight = false;
async function handleV2FileDrop(filePath, droppedFile = null) {
  if ((!filePath && !droppedFile) || v2PackageInFlight) return;
  v2PackageInFlight = true;

  try {
    if (!showPackageProgressModal()) return;

    let result;
    try {
      result = droppedFile
        ? await window.crate.v2PackageDroppedFile(droppedFile)
        : await window.crate.v2PackageFile(filePath);
    } catch (_) {
      showToast('Crate could not package that file. Try again.');
      return;
    } finally {
      hidePackageProgressModal();
    }

    if (result.error === 'limit_reached') {
      showPackageLimitModal(result);
      return;
    }

    if (result.error === 'file_unavailable') {
      showToast('Crate could not read that dropped file. Use Browse and try again.');
      return;
    }

    if (result.error) {
      showToast('Error: ' + result.error);
      return;
    }

    showV2Results(result);
    state.usage = await window.crate.getUsage();
    renderFooter();
  } finally {
    v2PackageInFlight = false;
  }
}

// ===== Helpers =====
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ===== Start =====
document.addEventListener('DOMContentLoaded', init);
