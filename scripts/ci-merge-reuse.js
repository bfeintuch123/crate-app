#!/usr/bin/env node
'use strict';

// Decides whether a push to v2.4.x has to run the source suite again.
//
// A merge into v2.4.x normally produces the same files the pull request's own
// run has just tested, because the branch must be up to date before it merges.
// This says "reuse" only when all of the following are proven, and "run" for
// anything else, including any error:
//
//   1. the push added exactly one merge commit: parents (old tip, PR head);
//   2. the PR head already contained the old tip, and the merge commit has the
//      same tree, so the files are identical, byte for byte;
//   3. the merge changes no file that decides how CI or a release works
//      (RERUN_ALWAYS). A version change always runs the suite on its own merge
//      commit, which is the evidence the release playbook binds to;
//   4. every run of this workflow for that PR head, in this repository,
//      succeeded, and the newest one finished less than a day ago.
//
// Zero external dependencies; it runs before npm ci.
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const WORKFLOW_PATH = '.github/workflows/security-gate.yml';
const PROTECTED_REF = 'refs/heads/v2.4.x';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RERUN_ALWAYS = [/^package(-lock)?\.json$/, /^\.github\//, /^scripts\//, /^vendor\//, /^native\//, /^\.gitmodules$/, /^\.npmrc$/];
const SHA = /^[a-f0-9]{40}$/;

class RunSuite extends Error {}

function need(condition, reason) {
  if (!condition) throw new RunSuite(reason);
}

function runGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
}

// The merged PR head, once the files are proven to be the ones it was tested with.
function provenHead({ event, ref, sha, before }, git = runGit) {
  const read = args => {
    const { status, stdout } = git(args);
    need(status === 0, `git ${args[0]} failed`);
    return stdout;
  };
  need(event === 'push' && ref === PROTECTED_REF, 'not a push to v2.4.x');
  need(SHA.test(sha) && SHA.test(before), 'the pushed commits are not known');
  const [commit, ...parents] = read(['rev-list', '--parents', '--max-count=1', sha]).trim().split(' ');
  need(commit === sha && parents.length === 2 && parents[0] === before, 'the push is not one merge commit on the old tip');
  const head = parents[1];
  need(git(['merge-base', '--is-ancestor', before, head]).status === 0, 'the PR head did not contain the old tip');
  const [merged, tested] = [sha, head].map(value => read(['rev-parse', `${value}^{tree}`]).trim());
  need(SHA.test(merged) && merged === tested, 'the merge commit has other files than the PR head');
  const changed = read(['diff', '--name-only', '--no-renames', '-z', before, sha]).split('\0').filter(Boolean);
  const decides = changed.find(file => RERUN_ALWAYS.some(pattern => pattern.test(file)));
  need(!decides, `${decides} changed`);
  return head;
}

// The newest successful run of the PR head, or a reason to run the suite.
function provenRun(runs, { head, repository, now = Date.now() }) {
  need(Array.isArray(runs) && runs.length > 0, 'the PR head has no run');
  for (const run of runs) {
    need(run && run.head_sha === head && run.event === 'pull_request' && run.path === WORKFLOW_PATH &&
      run.head_repository?.full_name === repository && run.repository?.full_name === repository, 'a run of the PR head is not the one expected');
    need(run.status === 'completed' && run.conclusion === 'success', `run ${run.id} of the PR head is ${run.conclusion || run.status}`);
  }
  const newest = runs.reduce((latest, run) => (Date.parse(run.updated_at) > Date.parse(latest.updated_at) ? run : latest));
  const age = now - Date.parse(newest.updated_at);
  need(age >= 0 && age < MAX_AGE_MS, 'the PR head was not tested within the last day');
  return newest;
}

async function fetchRuns({ api, repository, head, token }, request = fetch) {
  const url = `${api}/repos/${repository}/actions/workflows/security-gate.yml/runs?event=pull_request&head_sha=${head}&per_page=100`;
  const response = await request(url, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(20000),
  });
  need(response.ok, `GitHub answered ${response.status}`);
  const body = await response.json();
  need(body.total_count === body.workflow_runs?.length, 'GitHub did not list every run');
  return body.workflow_runs;
}

async function decide(env, { git = runGit, request = fetch, now = Date.now() } = {}) {
  try {
    const head = provenHead({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, before: env.PUSH_BEFORE }, git);
    const repository = env.GITHUB_REPOSITORY;
    const runs = await fetchRuns({ api: env.GITHUB_API_URL, repository, head, token: env.GITHUB_TOKEN }, request);
    const run = provenRun(runs, { head, repository, now });
    return { reuse: true, head, reason: `the same files passed as ${head} in run ${run.id}`, url: run.html_url };
  } catch (error) {
    return { reuse: false, reason: error instanceof RunSuite ? error.message : `the check failed: ${error.message}` };
  }
}

async function main(env = process.env) {
  const decision = await decide(env);
  const line = decision.reuse ? `Suite not run again: ${decision.reason} (${decision.url})` : `Running the suite: ${decision.reason}`;
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  fs.appendFileSync(env.GITHUB_OUTPUT, `reuse=${decision.reuse}\n`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`ci-merge-reuse: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { RERUN_ALWAYS, decide, fetchRuns, provenHead, provenRun };
