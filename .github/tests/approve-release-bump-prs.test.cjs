const assert = require('node:assert/strict');
const { test } = require('node:test');
const approve = require('../scripts/approve-release-bump-prs.cjs');
const missedRun = require('./fixtures/pr-514-log-cache.json');

process.env.GH_TOKEN = 'test-token';
const repository = 'cloudfoundry/cf-k8s-releases';

function pull(number = 1, extra = {}) {
  return {
    number, node_id: 'PR_' + number, state: 'open', draft: false,
    user: { login: 'github-actions[bot]' },
    labels: [{ name: 'release-bump' }, { name: 'release-bump-automerge' }],
    head: { sha: 'sha' + number, ref: 'release-bump/test-' + number, repo: { full_name: repository } },
    mergeable_state: 'blocked', ...extra
  };
}

function run(pr = pull(), extra = {}) {
  return {
    id: 100, workflow_id: 10, check_suite_id: 1100,
    path: '.github/workflows/cf-networking-verify.yaml', event: 'pull_request',
    head_sha: pr.head.sha, head_branch: pr.head.ref, pull_requests: [{ number: pr.number }],
    status: 'completed', conclusion: 'action_required', run_attempt: 1, ...extra
  };
}

function suite(item) {
  return {
    databaseId: item.check_suite_id, app: { slug: 'github-actions' },
    conclusion: item.conclusion?.toUpperCase(), workflowRun: { databaseId: item.id }
  };
}

function review(state = 'APPROVED', extra = {}) {
  return { id: 1, state, commit_id: 'sha1', user: { login: 'reviewer' }, ...extra };
}

async function simulate(options = {}) {
  const pulls = options.pulls || [pull()];
  const items = (options.runs || [run(pulls[0])]).map(item => structuredClone(item));
  const calls = { approvals: [], reviews: [], merges: [], autoMerge: [], errors: [], failures: [],
    summaries: [], suiteQueries: [], runReads: [], delays: [], filteredLists: 0 };
  const scans = new Map();
  const api = {
    rest: {
      pulls: {
        list: 'pulls.list', listReviews: 'pulls.reviews',
        get: async ({ pull_number }) => {
          const current = options.current?.[pull_number];
          return { data: current ? (Array.isArray(current) ? (current.length > 1 ? current.shift() : current[0]) : current) :
            pulls.find(pr => pr.number === pull_number) };
        },
        createReview: async params => calls.reviews.push(params),
        merge: async params => { calls.merges.push(params); return { data: { merged: true } }; }
      },
      actions: {
        listWorkflowRunsForRepo: 'actions.list',
        getWorkflowRun: async ({ run_id }) => {
          calls.runReads.push(run_id);
          const item = items.find(candidate => candidate.id === run_id);
          if (!item) throw Object.assign(new Error('run not found'), { status: 404 });
          const value = options.readRun ? options.readRun(item, calls) : item;
          return { data: structuredClone(value) };
        },
        approveWorkflowRun: async ({ run_id }) => {
          calls.approvals.push(run_id);
          const item = items.find(candidate => candidate.id === run_id);
          if (options.approveRun) return options.approveRun(item, calls);
          item.status = 'queued'; item.conclusion = null; item.run_attempt++;
        }
      }
    },
    paginate: async (endpoint, params) => {
      if (endpoint === 'pulls.list') return pulls;
      if (endpoint === 'pulls.reviews') return options.reviews?.[params.pull_number] || [];
      if (endpoint === 'actions.list') { calls.filteredLists++; return missedRun.filteredRuns; }
      throw new Error('unexpected endpoint');
    },
    graphql: async (query, params) => {
      if (!query.includes('checkSuites')) { calls.autoMerge.push(params); return {}; }
      calls.suiteQueries.push(params);
      if (options.queryErrors?.length) throw options.queryErrors.shift();
      if (!params.after) scans.set(params.sha, (scans.get(params.sha) || 0) + 1);
      const entries = options.suites ? options.suites(params.sha, scans.get(params.sha), items) :
        items.filter(item => item.head_sha === params.sha).map(suite);
      const index = params.after ? Number(params.after) : 0;
      const size = options.pageSize || 100;
      return { repository: { object: { oid: params.sha, checkSuites: {
        nodes: entries.slice(index, index + size),
        pageInfo: options.stalledCursor ? { hasNextPage: true, endCursor: 'stuck' } :
          { hasNextPage: index + size < entries.length, endCursor: String(index + size) }
      } } } };
    }
  };
  const core = {
    error: message => calls.errors.push(message), setFailed: message => calls.failures.push(message)
  };
  core.summary = {
    addRaw: message => { calls.summaries.push(message); return core.summary; }, write: async () => {}
  };
  await approve({ github: api, context: { repo: { owner: 'cloudfoundry', repo: 'cf-k8s-releases' } },
    core, wait: async ms => calls.delays.push(ms) });
  return calls;
}

test('PR 514 Log Cache is discovered and approved when filtered lists omit it', async () => {
  const pr = pull(514, { head: { sha: missedRun.run.head_sha, ref: missedRun.run.head_branch,
    repo: { full_name: repository } } });
  const calls = await simulate({ pulls: [pr], runs: [missedRun.run], suites: () => [missedRun.suite] });
  assert.deepEqual(calls.approvals, [49661389926]);
  assert.equal(calls.filteredLists, 0);
  assert.equal(calls.failures.length, 0);
  assert.equal(calls.autoMerge.length, 1);
  assert.ok(calls.summaries.some(message => message.includes('confirmed verification approval')));
});

test('all check-suite pages are processed', async () => {
  const calls = await simulate({ runs: [run(), run(pull(), { id: 200, check_suite_id: 1200, workflow_id: 20 })], pageSize: 1 });
  assert.deepEqual(calls.approvals, [100, 200]);
  assert.ok(calls.suiteQueries.some(params => params.after === '1'));
  assert.equal(calls.failures.length, 0);
});

test('approval is confirmed after delayed visibility', async () => {
  let readsAfterApproval = 0;
  const calls = await simulate({ approveRun: item => { item.approvalSent = true; }, readRun: item => {
    if (item.approvalSent && ++readsAfterApproval >= 3) { item.status = 'queued'; item.conclusion = null; }
    return item;
  } });
  assert.deepEqual(calls.delays, [1000, 2000]);
  assert.equal(calls.failures.length, 0);
});

test('a successful POST cannot hide an approval that remains blocked', async () => {
  const calls = await simulate({ approveRun: () => {} });
  assert.equal(calls.failures.length, 1);
  assert.equal(calls.autoMerge.length, 0);
  assert.ok(calls.summaries.some(message => message.includes('Run still requires approval') && message.includes('/actions/runs/100')));
});

test('an approval-required suite without a run is reported', async () => {
  const calls = await simulate({ suites: () => [suite(run()), {
    databaseId: 9999, app: { slug: 'github-actions' }, conclusion: 'ACTION_REQUIRED', workflowRun: null
  }] });
  assert.deepEqual(calls.approvals, [100]);
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /9999.*has no workflow run/);
  assert.equal(calls.autoMerge.length, 0);
});

test('unresolved direct run lookup is visible while other runs are approved', async () => {
  const calls = await simulate({ suites: () => [suite(run()), {
    databaseId: 9999, app: { slug: 'github-actions' }, conclusion: 'ACTION_REQUIRED', workflowRun: { databaseId: 999 }
  }] });
  assert.deepEqual(calls.approvals, [100]);
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /Cannot resolve run.*999/);
});

test('a failed approval does not prevent approving another run', async () => {
  const calls = await simulate({ runs: [run(), run(pull(), { id: 200, check_suite_id: 1200, workflow_id: 20 })],
    approveRun: item => {
      if (item.id === 100) throw Object.assign(new Error('permission denied'), { status: 403 });
      item.status = 'queued'; item.conclusion = null;
    } });
  assert.deepEqual(calls.approvals, [100, 200]);
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /permission denied/);
});

test('a lost approval response is accepted only after state confirmation', async () => {
  const calls = await simulate({ approveRun: item => {
    item.status = 'queued'; item.conclusion = null;
    throw Object.assign(new Error('already approved'), { status: 403 });
  } });
  assert.equal(calls.failures.length, 0);
  assert.deepEqual(calls.approvals, [100]);
});

test('new approval-required suites discovered during reconciliation are reported', async () => {
  const calls = await simulate({ runs: [run(), run(pull(), { id: 200, check_suite_id: 1200, workflow_id: 20 })],
    suites: (sha, scan, items) => items.slice(0, scan === 1 ? 1 : 2).map(suite) });
  assert.deepEqual(calls.approvals, [100]);
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /Unresolved verification approval.*200/);
});

test('temporary API errors are retried with bounded backoff', async () => {
  const calls = await simulate({ queryErrors: [Object.assign(new Error('unavailable'), { status: 503 })] });
  assert.deepEqual(calls.delays, [1000]);
  assert.equal(calls.failures.length, 0);
});

test('permanent API errors are not retried or hidden', async () => {
  const calls = await simulate({ queryErrors: [Object.assign(new Error('forbidden'), { status: 403 })] });
  assert.equal(calls.failures.length, 1);
  assert.deepEqual(calls.delays, []);
  assert.deepEqual(calls.approvals, []);
});

test('repeated temporary errors stop after three requests and fail visibly', async () => {
  const calls = await simulate({ queryErrors: Array.from({ length: 3 }, () =>
    Object.assign(new Error('unavailable'), { status: 503 })) });
  assert.deepEqual(calls.delays, [1000, 2000]);
  assert.equal(calls.suiteQueries.length, 3);
  assert.equal(calls.failures.length, 1);
});

test('nonadvancing pagination fails instead of looping or accepting incomplete discovery', async () => {
  const calls = await simulate({ stalledCursor: true });
  assert.equal(calls.suiteQueries.length, 2);
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /pagination did not advance/);
});

test('a discovery error for one PR does not prevent processing another PR', async () => {
  const calls = await simulate({ pulls: [pull(1), pull(2)],
    runs: [run(), run(pull(2), { id: 200, check_suite_id: 1200 })],
    queryErrors: [Object.assign(new Error('forbidden'), { status: 403 })] });
  assert.deepEqual(calls.approvals, [200]);
  assert.equal(calls.reviews[0].pull_number, 2);
  assert.equal(calls.failures.length, 1);
});

test('already-approved PRs still receive workflow approval without a duplicate review', async () => {
  const calls = await simulate({ reviews: { 1: [review()] } });
  assert.deepEqual(calls.approvals, [100]);
  assert.deepEqual(calls.reviews, []);
  assert.equal(calls.autoMerge.length, 1);
});

test('repeated polls do not repeat completed approvals or existing auto-merge', async () => {
  const calls = await simulate({ pulls: [pull(1, { auto_merge: {} })],
    runs: [run(pull(), { conclusion: 'success' })], reviews: { 1: [review()] } });
  assert.deepEqual(calls.approvals, []);
  assert.deepEqual(calls.reviews, []);
  assert.deepEqual(calls.autoMerge, []);
});

test('changed commits are not approved or configured for auto-merge', async () => {
  const changed = pull(1, { head: { ...pull().head, sha: 'new' } });
  const calls = await simulate({ current: { 1: changed } });
  assert.deepEqual(calls.approvals, []);
  assert.deepEqual(calls.reviews, []);
  assert.deepEqual(calls.autoMerge, []);
});

test('head changes after review prevent enabling auto-merge', async () => {
  const original = pull();
  const changed = pull(1, { head: { ...original.head, sha: 'new' } });
  const calls = await simulate({ runs: [run(original, { conclusion: 'success' })],
    current: { 1: [original, changed] } });
  assert.equal(calls.reviews.length, 1);
  assert.deepEqual(calls.autoMerge, []);
});

test('changes requested prevent review and auto-merge while workflow approval continues', async () => {
  const calls = await simulate({ reviews: { 1: [review('CHANGES_REQUESTED'), review('COMMENTED', { id: 2 })] } });
  assert.deepEqual(calls.approvals, [100]);
  assert.deepEqual(calls.reviews, []);
  assert.deepEqual(calls.autoMerge, []);
});

test('major or otherwise noneligible bumps receive approval without auto-merge', async () => {
  const calls = await simulate({ pulls: [pull(1, { labels: [{ name: 'release-bump' }] })] });
  assert.deepEqual(calls.approvals, [100]);
  assert.equal(calls.reviews.length, 1);
  assert.deepEqual(calls.autoMerge, []);
});

test('clean PRs use squash merge with the expected head SHA', async () => {
  const calls = await simulate({ pulls: [pull(1, { mergeable_state: 'clean' })] });
  assert.equal(calls.merges[0].sha, 'sha1');
  assert.equal(calls.merges[0].merge_method, 'squash');
  assert.deepEqual(calls.autoMerge, []);
});

test('empty discovery fails instead of claiming successful processing', async () => {
  const calls = await simulate({ runs: [] });
  assert.equal(calls.failures.length, 1);
  assert.match(calls.errors[0], /No verification workflow runs discovered/);
});

test('only the newest run of a workflow is approved', async () => {
  const calls = await simulate({ runs: [run(), run(pull(), { id: 200, check_suite_id: 1200, conclusion: 'success' })] });
  assert.deepEqual(calls.approvals, []);
  assert.equal(calls.failures.length, 0);
});

test('waiting for an environment does not invoke workflow approval', async () => {
  const calls = await simulate({ runs: [run(pull(), { status: 'waiting', conclusion: null })] });
  assert.deepEqual(calls.approvals, []);
  assert.equal(calls.failures.length, 0);
});

test('approval-required runs from the wrong PR, branch, event, SHA or workflow are rejected', async () => {
  for (const extra of [{ pull_requests: [{ number: 99 }] }, { head_branch: 'other' },
    { event: 'push' }, { head_sha: 'old' }, { path: '.github/workflows/cf-networking-release.yaml' }]) {
    const item = run(pull(), extra);
    const calls = await simulate({ runs: [item], suites: () => [suite(item)] });
    assert.deepEqual(calls.approvals, []);
    assert.equal(calls.failures.length, 1);
  }
});

test('only release-bump PRs from the expected author, branch and repository are processed', async () => {
  for (const mutate of [pr => pr.labels = [], pr => pr.draft = true, pr => pr.user.login = 'someone',
    pr => pr.head.ref = 'feature', pr => pr.head.repo.full_name = 'someone/fork']) {
    const pr = pull(); mutate(pr);
    const calls = await simulate({ pulls: [pr] });
    assert.deepEqual(calls.approvals, []);
    assert.deepEqual(calls.suiteQueries, []);
  }
});
