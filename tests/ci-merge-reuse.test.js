'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { decide } = require('../scripts/ci-merge-reuse');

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
    repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY },
    status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/1',
    updated_at: new Date(NOW - HOUR).toISOString(), ...change,
  };
}

function ask(repo, sha, { runs = [run(repo.head)], env = {}, answer = null } = {}) {
  const requests = [];
  const request = async (url, options) => {
    requests.push({ url, options });
    return answer ? answer() : { ok: true, json: async () => ({ total_count: runs.length, workflow_runs: runs }) };
  };
  return decide({
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/v2.4.x', GITHUB_SHA: sha, PUSH_BEFORE: repo.before,
    GITHUB_REPOSITORY: REPOSITORY, GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'token', ...env,
  }, { git: repo.read, request, now: NOW }).then(decision => ({ ...decision, requests }));
}

test('a merge commit with the files its PR head passed with reuses that run', async t => {
  const repo = repository(t);
  const decision = await ask(repo, repo.merge());
  assert.equal(decision.reuse, true, decision.reason);
  assert.equal(decision.head, repo.head);
  assert.equal(decision.url, 'https://example.invalid/1');
  assert.equal(decision.requests.length, 1);
  assert.match(decision.requests[0].url, new RegExp(`/security-gate\\.yml/runs\\?event=pull_request&head_sha=${repo.head}&`));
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
  for (const env of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/main' }, { PUSH_BEFORE: '0'.repeat(40) }]) {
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
    'a push run': [run(repo.head, { event: 'push' })],
    'an old run': [run(repo.head, { updated_at: new Date(NOW - 24 * HOUR).toISOString() })],
    'a run from the future': [run(repo.head, { updated_at: new Date(NOW + HOUR).toISOString() })],
    'a run without a time': [run(repo.head, { updated_at: null })],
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
