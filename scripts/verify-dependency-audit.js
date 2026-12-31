'use strict';

// Dependency audit gate with zero exceptions.
//
// CI runs this script instead of `npm audit --audit-level=high`. It runs
// `npm audit --json` itself, validates the full report v2 structure and
// severity consistency, and fails closed on any high or critical finding
// (whether in metadata counts, vulnerability entries, or advisory objects).
//
// No argument, environment variable or file substitutes the report or disables
// a check. The environment is passed to npm unchanged so the workflow's npm
// configuration applies to the audit exactly as before.

const childProcess = require('node:child_process');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const AUDIT_ARGS = Object.freeze(['audit', '--json', '--registry=https://registry.npmjs.org/']);
const AUDIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const SEVERITIES = Object.freeze(['info', 'low', 'moderate', 'high', 'critical']);
const REPORT_KEYS = Object.freeze(['auditReportVersion', 'metadata', 'vulnerabilities']);

// npm audit JSON (report version 2, npm 10) entry and advisory shapes. Both are
// checked as total shapes: an unknown or missing field fails.
const ENTRY_KEYS = Object.freeze(['effects', 'fixAvailable', 'isDirect', 'name', 'nodes', 'range', 'severity', 'via']);
const ADVISORY_KEYS = Object.freeze(['cvss', 'cwe', 'dependency', 'name', 'range', 'severity', 'source', 'title', 'url']);
const METADATA_KEYS = Object.freeze(['dependencies', 'vulnerabilities']);
const DEPENDENCY_COUNT_KEYS = Object.freeze(['dev', 'optional', 'peer', 'peerOptional', 'prod', 'total']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function hasExactKeys(object, keys) {
  return isDeepStrictEqual(Object.keys(object).sort(), [...keys]);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== '';
}

function severityRank(severity) {
  return SEVERITIES.indexOf(severity);
}

function failure(rule, message) {
  return Object.freeze({ rule, message });
}

// Rule a (part): the audit output must be one JSON document.
function parseAuditOutput(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { report: null, failure: failure('report-json', 'npm audit printed no report.') };
  }
  try {
    return { report: JSON.parse(text), failure: null };
  } catch (error) {
    return { report: null, failure: failure('report-json', 'npm audit output is not valid JSON.') };
  }
}

function advisoryShapeIsValid(item, entryName) {
  if (!isPlainObject(item) || !hasExactKeys(item, ADVISORY_KEYS)) return false;
  let url;
  try {
    url = new URL(item.url);
  } catch (error) {
    return false;
  }
  return Number.isSafeInteger(item.source) && item.source > 0 &&
    item.name === entryName && item.dependency === entryName &&
    isNonEmptyString(item.title) && url.protocol === 'https:' &&
    SEVERITIES.includes(item.severity) && isNonEmptyString(item.range) &&
    Array.isArray(item.cwe) && item.cwe.every(isNonEmptyString) &&
    isPlainObject(item.cvss) && typeof item.cvss.score === 'number' &&
    (item.cvss.vectorString === null || typeof item.cvss.vectorString === 'string');
}

// Rule a: total report shape. Every entry and every via member is checked,
// whatever its severity.
function reportStructureFailures(report) {
  if (!isPlainObject(report)) return [failure('report-shape', 'Audit report is not a JSON object.')];
  if (hasOwn(report, 'error')) {
    return [failure('report-error', 'npm audit reported an error instead of a report.')];
  }
  if (!hasExactKeys(report, REPORT_KEYS)) {
    return [failure('report-shape', `Audit report has unexpected top-level fields: ${Object.keys(report).sort().join(', ')}.`)];
  }
  if (report.auditReportVersion !== 2) {
    return [failure('report-version', 'Audit report version is not 2.')];
  }
  const { metadata } = report;
  if (!isPlainObject(metadata) || !hasExactKeys(metadata, METADATA_KEYS) ||
      !isPlainObject(metadata.vulnerabilities) || !hasExactKeys(metadata.vulnerabilities, [...SEVERITIES, 'total'].sort()) ||
      !isPlainObject(metadata.dependencies) || !hasExactKeys(metadata.dependencies, DEPENDENCY_COUNT_KEYS)) {
    return [failure('report-shape', 'Audit report metadata is missing or has unexpected fields.')];
  }
  const counts = metadata.vulnerabilities;
  if (![...SEVERITIES, 'total'].every(key => isCount(counts[key])) ||
      !DEPENDENCY_COUNT_KEYS.every(key => isCount(metadata.dependencies[key]))) {
    return [failure('report-shape', 'Audit report counts are not non-negative integers.')];
  }
  if (SEVERITIES.reduce((sum, key) => sum + counts[key], 0) !== counts.total) {
    return [failure('report-shape', 'Audit report severity counts do not add up to the total.')];
  }
  if (!isPlainObject(report.vulnerabilities)) {
    return [failure('report-shape', 'Audit report vulnerabilities is missing or not an object.')];
  }
  const failures = [];
  for (const [name, entry] of Object.entries(report.vulnerabilities)) {
    const label = JSON.stringify(name);
    if (!isPlainObject(entry) || !hasExactKeys(entry, ENTRY_KEYS) || entry.name !== name ||
        !SEVERITIES.includes(entry.severity) || typeof entry.isDirect !== 'boolean' ||
        typeof entry.range !== 'string' ||
        !(typeof entry.fixAvailable === 'boolean' || isPlainObject(entry.fixAvailable)) ||
        !Array.isArray(entry.effects) || !entry.effects.every(isNonEmptyString) ||
        !Array.isArray(entry.nodes) || entry.nodes.length === 0 || !entry.nodes.every(isNonEmptyString) ||
        !Array.isArray(entry.via) || entry.via.length === 0) {
      failures.push(failure('report-shape', `Audit report entry ${label} has an unexpected shape.`));
      continue;
    }
    for (const item of entry.via) {
      if (typeof item === 'string') {
        if (item === name || !hasOwn(report.vulnerabilities, item)) {
          failures.push(failure('report-via', `Audit report entry ${label} names a missing or self via ${JSON.stringify(item)}.`));
        }
      } else if (!advisoryShapeIsValid(item, name)) {
        failures.push(failure('report-advisory', `Audit report entry ${label} has a malformed advisory in via.`));
      }
    }
    for (const effect of entry.effects) {
      if (!hasOwn(report.vulnerabilities, effect)) {
        failures.push(failure('report-via', `Audit report entry ${label} names a missing effect ${JSON.stringify(effect)}.`));
      }
    }
  }
  return failures;
}

// Severity consistency, as npm derives it (@npmcli/arborist lib/vuln.js and
// @npmcli/metavuln-calculator lib/advisory.js): an entry's severity is the
// maximum over its advisories. Every entry must also lead, through string
// vias, to an entry with an advisory object; cycles cannot justify themselves.
function severityConsistencyFailures(report) {
  const vulnerabilities = report.vulnerabilities;
  const failures = [];
  const rooted = new Set(Object.values(vulnerabilities)
    .filter(entry => entry.via.some(item => typeof item !== 'string'))
    .map(entry => entry.name));
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of Object.values(vulnerabilities)) {
      if (!rooted.has(entry.name) && entry.via.some(item => typeof item === 'string' && rooted.has(item))) {
        rooted.add(entry.name);
        changed = true;
      }
    }
  }
  for (const entry of Object.values(vulnerabilities)) {
    const own = Math.max(-1, ...entry.via.filter(item => typeof item !== 'string').map(item => severityRank(item.severity)));
    const named = Math.max(-1, ...entry.via.filter(item => typeof item === 'string')
      .map(item => severityRank(vulnerabilities[item].severity)));
    const rank = severityRank(entry.severity);
    if (rank < own || rank > Math.max(own, named)) {
      failures.push(failure('report-severity', `Audit report entry ${JSON.stringify(entry.name)} has severity ${entry.severity}, inconsistent with its via.`));
    }
    if (!rooted.has(entry.name)) {
      failures.push(failure('report-via', `Audit report entry ${JSON.stringify(entry.name)} does not lead to any advisory.`));
    }
  }
  return failures;
}

// Rules b and c (counts): metadata counts agree with the listed entries.
function countFailures(report) {
  const counts = report.metadata.vulnerabilities;
  const failures = [];
  for (const severity of SEVERITIES) {
    const listed = Object.values(report.vulnerabilities).filter(entry => entry.severity === severity).length;
    if (listed !== counts[severity]) {
      failures.push(failure(
        severity === 'critical' ? 'critical' : severity === 'high' ? 'high-count' : 'report-counts',
        `Audit report counts ${counts[severity]} ${severity} findings in metadata but lists ${listed}.`
      ));
    }
  }
  return failures;
}

function advisoryObjects(report) {
  return Object.values(report.vulnerabilities).flatMap(entry => entry.via
    .filter(item => typeof item !== 'string')
    .map(item => ({ entryName: entry.name, item })));
}

function evaluateDependencyAudit({ report }) {
  const structure = reportStructureFailures(report);
  if (structure.length > 0) return { ok: false, usedException: false, failures: structure, counts: null };
  const counts = report.metadata.vulnerabilities;
  const entries = Object.values(report.vulnerabilities);
  const advisories = advisoryObjects(report);
  const failures = [...severityConsistencyFailures(report)];

  // No critical finding, as an entry or as an advisory anywhere.
  const criticalEntries = entries.filter(entry => entry.severity === 'critical').map(entry => entry.name).sort();
  const criticalAdvisories = advisories.filter(({ item }) => item.severity === 'critical').map(({ entryName }) => entryName).sort();
  if (counts.critical !== 0 || criticalEntries.length !== 0 || criticalAdvisories.length !== 0) {
    failures.push(failure(
      'critical',
      `Critical findings are not allowed (metadata ${counts.critical}, entries: ${criticalEntries.join(', ') || 'none'}, advisories under: ${criticalAdvisories.join(', ') || 'none'}).`
    ));
  }
  failures.push(...countFailures(report).filter(item => item.rule !== 'critical'));

  // Any high or critical advisory fails, whatever the severity of its entry.
  for (const { entryName, item } of advisories) {
    if (severityRank(item.severity) >= severityRank('high')) {
      failures.push(failure('advisory-severity', `A ${item.severity} advisory (${item.url}) under ${JSON.stringify(entryName)} is not allowed.`));
    }
  }

  const highNames = entries.filter(entry => entry.severity === 'high').map(entry => entry.name).sort();
  if (highNames.length > 0) {
    failures.push(failure('high-set', `High findings are not allowed: ${highNames.join(', ')}.`));
  }
  if (counts.high !== 0 && counts.high === highNames.length) {
    failures.push(failure('high-count', `Expected 0 high findings; metadata counts ${counts.high} and the report lists ${highNames.length}.`));
  }

  return { ok: failures.length === 0, usedException: false, failures, counts };
}

function formatResult(result) {
  if (!result.ok) {
    return {
      output: [],
      errors: [
        `Dependency audit gate failed: [${result.failures[0].rule}] ${result.failures[0].message}`,
        'All violations:',
        ...result.failures.map(item => `- [${item.rule}] ${item.message}`),
      ],
    };
  }
  const { counts } = result;
  const lower = `Findings below high (not gating): moderate ${counts.moderate}, low ${counts.low}, info ${counts.info}.`;
  return { output: ['Dependency audit gate passed: no high or critical findings.', lower], errors: [] };
}

function runNpmAudit(projectRoot) {
  const result = childProcess.spawnSync('npm', AUDIT_ARGS, {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: AUDIT_MAX_OUTPUT_BYTES,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    const reason = result.error.code === 'ENOBUFS'
      ? `its output exceeded ${AUDIT_MAX_OUTPUT_BYTES} bytes`
      : `it could not be run (${result.error.code || 'error'})`;
    return { stdout: null, failure: failure('report-json', `npm audit failed: ${reason}.`) };
  }
  if (result.signal !== null || (result.status !== 0 && result.status !== 1)) {
    return {
      stdout: null,
      failure: failure('report-json', `npm audit ended unexpectedly (${result.signal ? `signal ${result.signal}` : `status ${result.status}`}).`),
    };
  }
  return { stdout: result.stdout, failure: null };
}

function run(argv = process.argv.slice(2), dependencies = {}) {
  const writeOutput = dependencies.writeOutput || console.log;
  const writeError = dependencies.writeError || console.error;
  const setExitCode = dependencies.setExitCode || (code => { process.exitCode = code; });
  if (argv.length !== 0) {
    writeError('Usage: node scripts/verify-dependency-audit.js');
    setExitCode(2);
    return { exitCode: 2, result: null };
  }
  const projectRoot = path.resolve(__dirname, '..');
  const audit = runNpmAudit(projectRoot);
  let result;
  if (audit.failure) {
    result = { ok: false, usedException: false, failures: [audit.failure], counts: null };
  } else {
    const parsed = parseAuditOutput(audit.stdout);
    result = parsed.failure
      ? { ok: false, usedException: false, failures: [parsed.failure], counts: null }
      : evaluateDependencyAudit({ report: parsed.report });
  }
  const formatted = formatResult(result);
  if (formatted.output.length > 0) writeOutput(formatted.output.join('\n'));
  if (formatted.errors.length > 0) writeError(formatted.errors.join('\n'));
  const exitCode = result.ok ? 0 : 1;
  if (exitCode !== 0) setExitCode(exitCode);
  return { exitCode, result };
}

if (require.main === module) run();

module.exports = {
  AUDIT_ARGS,
  evaluateDependencyAudit,
  formatResult,
  parseAuditOutput,
  run,
};
