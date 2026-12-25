'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { decide, main } = require('../scripts/ci-merge-reuse');

const REPOSITORY = 'bfeintuch123/crate-app';
const NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 60 * 60 * 1000;

// A small repository with an old tip and a PR branch; `merge` adds the merge commit.
function repository(t, { file = 'main.js' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-merge-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
    git('add', '--all');
    git('commit', '--quiet', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=v2.4.x');
  const before = commit('main.js', 'old\n');
  git('checkout', '--quiet', '-b', 'pr');
  const head = commit(file, 'new\n');
  git('checkout', '--quiet', 'v2.4.x');
  const read = args => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
    return { status: result.status, stdout: result.stdout };
  };
  const merge = () => {
    git('merge', '--quiet', '--no-ff', '-m', 'merge', 'pr');
    return git('rev-parse', 'HEAD');
  };
  return { before, head, git, commit, merge, read };
}

function run(head, change = {}) {
  return {
    id: 1, head_sha: head, event: 'pull_request', path: '.github/workflows/security-gate.yml',
    repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, head_branch: 'pr',
    status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/1',
    created_at: new Date(NOW - HOUR).toISOString(), ...change,
  };
}

function pull(repo, sha, change = {}) {
  return {
    number: 7, merge_commit_sha: sha, merged_at: new Date(NOW).toISOString(),
    head: { sha: repo.head, ref: 'pr', repo: { full_name: REPOSITORY } }, base: { ref: 'v2.4.x', repo: { full_name: REPOSITORY } }, ...change,
  };
}

function ask(repo, sha, {
  runs = [run(repo.head)], env = {}, answer = null, pulls = [pull(repo, sha)], siblings = pulls,
  events = [{ event: 'ready_for_review' }, { event: 'merged' }], decideWith = decide,
} = {}) {
  const requests = [];
  const request = async (url, options) => {
    requests.push({ url, options });
    if (url.includes('/commits/')) return { ok: true, json: async () => pulls };
    if (url.includes('/pulls?')) return { ok: true, json: async () => siblings };
    if (url.includes('/issues/')) return { ok: true, json: async () => events };
    return answer ? answer() : { ok: true, json: async () => ({ total_count: runs.length, workflow_runs: runs }) };
  };
  return decideWith({
    GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/v2.4.x', GITHUB_SHA: sha, PUSH_BEFORE: repo.before,
    GITHUB_REPOSITORY: REPOSITORY, GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'token', ...env,
  }, { git: repo.read, request, now: NOW }).then(decision => ({ ...decision, requests }));
}

test('a merge commit with the files its PR head passed with reuses that run', async t => {
  const repo = repository(t);
  const decision = await ask(repo, repo.merge());
  assert.equal(decision.reuse, true, decision.reason);
  assert.equal(decision.head, repo.head);
  assert.equal(decision.url, 'https://example.invalid/1');
  assert.deepEqual(decision.requests.slice(0, 3).map(({ url }) => url.replace(/^.*crate-app\//, '')), [
    `commits/${repo.git('rev-parse', 'HEAD')}/pulls?per_page=100`,
    'pulls?state=all&head=bfeintuch123%3Apr&per_page=100',
    'issues/7/events?per_page=100',
  ]);
  assert.equal(decision.requests.length, 4);
  assert.match(decision.requests[3].url, new RegExp(`/security-gate\\.yml/runs\\?event=pull_request&head_sha=${repo.head}&`));
});

test('any other push runs the suite without asking GitHub', async t => {
  const cases = {
    'a direct commit': repo => repo.commit('main.js', 'direct\n'),
    'a squash merge': repo => { repo.git('merge', '--quiet', '--squash', 'pr'); repo.git('commit', '--quiet', '-m', 'squash'); return repo.git('rev-parse', 'HEAD'); },
    'a fast-forward': repo => { repo.git('merge', '--quiet', '--ff-only', 'pr'); return repo.head; },
    'a PR head behind the old tip': repo => { repo.before = repo.commit('other.js', 'x\n'); return repo.merge(); },
    'a merge commit with an extra change': repo => {
      repo.merge(); fs.writeFileSync(path.join(repo.git('rev-parse', '--show-toplevel'), 'main.js'), 'extra\n');
      repo.git('commit', '--quiet', '--all', '--amend', '--no-edit'); return repo.git('rev-parse', 'HEAD');
    },
    'two pushed commits': repo => { repo.merge(); return repo.commit('other.js', 'x\n'); },
    'an unknown commit': () => 'f'.repeat(40),
    'no commit': () => '',
  };
  for (const [name, push] of Object.entries(cases)) {
    const repo = repository(t);
    const decision = await ask(repo, push(repo));
    assert.equal(decision.reuse, false, name);
    assert.equal(decision.requests.length, 0, name);
  }
  const repo = repository(t);
  const sha = repo.merge();
  for (const env of [{ GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/main' }, { PUSH_BEFORE: '0'.repeat(40) }]) {
    assert.equal((await ask(repo, sha, { env })).reuse, false);
  }
});

test('a merge that changes how CI or a release works runs the suite', async t => {
  for (const file of ['package.json', 'package-lock.json', '.github/workflows/security-gate.yml', 'scripts/run-tests.js', 'native/x.swift', 'vendor/x.tgz', '.npmrc']) {
    const repo = repository(t, { file });
    const decision = await ask(repo, repo.merge());
    assert.equal(decision.reuse, false, file);
    assert.equal(decision.reason, `${file} changed`);
  }
});

test('only complete, recent and entirely successful evidence counts', async t => {
  const repo = repository(t);
  const sha = repo.merge();
  const good = run(repo.head);
  const cases = {
    'no run': [],
    'a failed run': [run(repo.head, { conclusion: 'failure' })],
    'a cancelled run beside a good one': [good, run(repo.head, { conclusion: 'cancelled' })],
    'an unfinished run beside a good one': [good, run(repo.head, { status: 'in_progress', conclusion: null })],
    'a run of another commit': [run(repo.before)],
    'a run from a fork': [run(repo.head, { head_repository: { full_name: 'someone/crate-app' } })],
    'a run of another workflow': [run(repo.head, { path: '.github/workflows/other.yml' })],
    'a run from another branch beside a good one': [good, run(repo.head, { head_branch: 'other' })],
    'a push run': [run(repo.head, { event: 'push' })],
    'an old run': [run(repo.head, { created_at: new Date(NOW - 24 * HOUR).toISOString() })],
    'a run from the future': [run(repo.head, { created_at: new Date(NOW + HOUR).toISOString() })],
    'a run without a time': [run(repo.head, { created_at: null })],
  };
  for (const [name, runs] of Object.entries(cases)) assert.equal((await ask(repo, sha, { runs })).reuse, false, name);
  const answers = {
    'an error answer': () => ({ ok: false, status: 403 }),
    'a partial list': () => ({ ok: true, json: async () => ({ total_count: 2, workflow_runs: [good] }) }),
    'no list': () => ({ ok: true, json: async () => ({}) }),
    'a network failure': () => { throw new Error('offline'); },
  };
  for (const [name, answer] of Object.entries(answers)) assert.equal((await ask(repo, sha, { answer })).reuse, false, name);
});

test('a pull request that may have run against another base is no evidence', async t => {
  const repo = repository(t);
  const sha = repo.merge();
  const own = pull(repo, sha);
  const other = { ref: 'other', repo: { full_name: REPOSITORY } };
  const cases = {
    'no pull request': { pulls: [] },
    'two pull requests for the merge': { pulls: [own, pull(repo, sha, { number: 8 })] },
    'another base': { pulls: [pull(repo, sha, { base: other })] },
    'another merge commit': { pulls: [pull(repo, sha, { merge_commit_sha: repo.before })] },
    'another head': { pulls: [pull(repo, sha, { head: { ...own.head, sha: repo.before } })] },
    'a fork': { pulls: [pull(repo, sha, { head: { ...own.head, repo: { full_name: 'someone/crate-app' } } })] },
    'an earlier pull request from the branch to another base': { siblings: [own, pull(repo, sha, { number: 6, base: other, merged_at: null })] },
    'a changed base': { events: [{ event: 'base_ref_changed' }, { event: 'merged' }] },
    'a base GitHub changed': { events: [{ event: 'automatic_base_change_succeeded' }, { event: 'merged' }] },
    'a history without the merge': { events: [] },
    'a history of more than one page': { events: Array.from({ length: 100 }, () => ({ event: 'merged' })) },
    'answers that are not lists': { siblings: {}, events: {} },
  };
  assert.equal((await ask(repo, sha)).reuse, true);
  for (const [name, change] of Object.entries(cases)) assert.equal((await ask(repo, sha, change)).reuse, false, name);
});

test('the script writes one decision and one plain line, whatever a file is called', async t => {
  const repo = repository(t, { file: 'scripts/x\n::set-output name=reuse::true\nreuse=true' });
  const plain = repository(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-merge-reuse-out-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  for (const [index, [candidate, expected]] of [[repo, 'false'], [plain, 'true']].entries()) {
    const env = { GITHUB_OUTPUT: path.join(directory, `output-${index}`), GITHUB_STEP_SUMMARY: path.join(directory, `summary-${index}`) };
    await ask(candidate, candidate.merge(), { env, decideWith: async (...args) => main(...args) });
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), `reuse=${expected}\n`);
    assert.equal(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), `${lines[index]}\n`);
  }
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^(?:Running the suite|Suite not run again): [\x20-\x7e]+$/);
});
