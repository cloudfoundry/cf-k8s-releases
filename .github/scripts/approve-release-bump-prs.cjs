module.exports = async function approveReleaseBumpPrs({ github, context, core, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (!process.env.GH_TOKEN) {
    throw new Error('Configure the RELEASE_BUMP_TOKEN repository secret.');
  }
  const repo = context.repo;
  const repository = repo.owner + '/' + repo.repo;
  const suiteQuery = 'query($owner: String!, $name: String!, $sha: String!, $after: String) {' +
    ' repository(owner: $owner, name: $name) { object(expression: $sha) { ... on Commit {' +
    ' oid checkSuites(first: 100, after: $after) { pageInfo { hasNextPage endCursor }' +
    ' nodes { databaseId conclusion app { slug } workflowRun { databaseId } } } } } } }';

  async function retry(request) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        const status = error.status;
        const headers = error.response?.headers || {};
        const transient = status === 429 || status >= 500 ||
          (status === 403 && (headers['retry-after'] || headers['x-ratelimit-remaining'] === '0')) ||
          ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code) ||
          error.errors?.some(item => item.type === 'RATE_LIMITED');
        if (!transient || attempt === 2) throw error;
        await wait(1000 * 2 ** attempt);
      }
    }
  }

  function requiresApproval(run) {
    return run.status === 'action_required' || run.conclusion === 'action_required';
  }

  function matchesPr(run, pr) {
    return run.event === 'pull_request' && run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref &&
      (!run.pull_requests.length || run.pull_requests.some(pull => pull.number === pr.number)) &&
      /^\.github\/workflows\/.+-verify\.yaml(?:@.*)?$/.test(run.path);
  }

  function runLink(id) {
    return 'https://github.com/' + repository + '/actions/runs/' + id;
  }

  async function discoverVerificationRuns(pr) {
    const suites = [];
    const cursors = new Set();
    let after = null;
    do {
      const result = await retry(() => github.graphql(suiteQuery, {
        owner: repo.owner, name: repo.repo, sha: pr.head.sha, after
      }));
      const commit = result.repository?.object;
      if (commit?.oid !== pr.head.sha || !commit.checkSuites) {
        throw new Error('Cannot read check suites for commit ' + pr.head.sha + '.');
      }
      suites.push(...commit.checkSuites.nodes);
      const page = commit.checkSuites.pageInfo;
      if (!page.hasNextPage) break;
      if (!page.endCursor || cursors.has(page.endCursor)) {
        throw new Error('Check-suite pagination did not advance.');
      }
      after = page.endCursor;
      cursors.add(after);
    } while (true);

    const errors = [];
    const latest = new Map();
    const seen = new Set();
    for (const suite of suites) {
      if (suite.app?.slug !== 'github-actions') continue;
      const id = suite.workflowRun?.databaseId;
      if (!id) {
        if (suite.conclusion === 'ACTION_REQUIRED') {
          errors.push('Approval-required check suite ' + suite.databaseId +
            ' has no workflow run: https://github.com/' + repository + '/pull/' + pr.number + '/checks');
        }
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        const { data: run } = await retry(() => github.rest.actions.getWorkflowRun({ ...repo, run_id: id }));
        if (run.id !== id || (run.check_suite_id && run.check_suite_id !== suite.databaseId)) {
          throw new Error('Check-suite/run identity mismatch: ' + runLink(id));
        }
        if (!matchesPr(run, pr)) {
          if (requiresApproval(run) || suite.conclusion === 'ACTION_REQUIRED') {
            errors.push('Approval-required run does not match this PR and a verification workflow: ' + runLink(id));
          }
          continue;
        }
        if (!latest.has(run.workflow_id) || latest.get(run.workflow_id).id < run.id) {
          latest.set(run.workflow_id, run);
        }
      } catch (error) {
        errors.push('Cannot resolve run ' + runLink(id) + ': ' + error.message);
      }
    }
    if (!latest.size) errors.push('No verification workflow runs discovered for commit ' + pr.head.sha + '.');
    return { runs: [...latest.values()], errors };
  }

  async function approveVerificationRuns(pr) {
    const discovery = await discoverVerificationRuns(pr);
    const errors = [...discovery.errors];
    for (const run of discovery.runs) {
      if (!requiresApproval(run)) continue;
      try {
        const { data: current } = await retry(() => github.rest.pulls.get({ ...repo, pull_number: pr.number }));
        if (current.state !== 'open' || current.draft || current.head.sha !== pr.head.sha) {
          core.summary.addRaw('PR #' + pr.number + ': changed while checking; retry on the next poll.', true);
          return false;
        }
        let approvalError;
        try {
          await retry(() => github.rest.actions.approveWorkflowRun({ ...repo, run_id: run.id }));
        } catch (error) {
          // The request may have succeeded despite a lost response or a concurrent approval.
          approvalError = error;
        }
        let confirmed = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await wait(1000 * 2 ** (attempt - 1));
          const { data: updated } = await retry(() => github.rest.actions.getWorkflowRun({ ...repo, run_id: run.id }));
          if (!matchesPr(updated, pr)) throw new Error('Run changed identity: ' + runLink(run.id));
          if (!requiresApproval(updated)) {
            confirmed = true;
            break;
          }
        }
        if (!confirmed) {
          throw new Error('Run still requires approval: ' + runLink(run.id) +
            (approvalError ? ' (' + approvalError.message + ')' : ''));
        }
        core.summary.addRaw('PR #' + pr.number + ': confirmed verification approval: ' + runLink(run.id), true);
      } catch (error) {
        errors.push(error.message);
      }
    }
    // Reconcile again to catch suites that became visible while approvals were processed.
    const final = await discoverVerificationRuns(pr);
    errors.push(...final.errors);
    for (const run of final.runs) {
      if (requiresApproval(run)) errors.push('Unresolved verification approval: ' + runLink(run.id));
    }
    if (errors.length) throw new Error([...new Set(errors)].join('\n'));
    core.summary.addRaw('PR #' + pr.number + ': verification discovery complete; no approvals outstanding.', true);
    return true;
  }

  const pulls = await retry(() => github.paginate(github.rest.pulls.list, {
    ...repo, state: 'open', base: 'main', per_page: 100
  }));
  const candidates = pulls.filter(pr =>
    !pr.draft && pr.labels.some(label => label.name === 'release-bump') &&
    pr.user.login === 'github-actions[bot]' &&
    pr.head.repo?.full_name === repository &&
    pr.head.ref.startsWith('release-bump/')
  );
  if (!candidates.length) {
    await core.summary.addRaw('No open release-bump PRs to process.').write();
    return;
  }

  let failed = false;
  for (const pr of candidates) {
    const number = pr.number;
    const sha = pr.head.sha;
    try {
      if (!await approveVerificationRuns(pr)) continue;

      const reviews = await retry(() => github.paginate(github.rest.pulls.listReviews, {
        ...repo, pull_number: number, per_page: 100
      }));
      const latestReviews = new Map();
      for (const review of reviews) {
        if (['COMMENTED', 'PENDING'].includes(review.state)) continue;
        if (!latestReviews.has(review.user.login) ||
            latestReviews.get(review.user.login).id < review.id) {
          latestReviews.set(review.user.login, review);
        }
      }
      if ([...latestReviews.values()].some(review => review.state === 'CHANGES_REQUESTED')) {
        core.summary.addRaw('PR #' + number + ': changes requested; skipping PR approval.', true);
        continue;
      }
      const alreadyApproved = [...latestReviews.values()].some(review =>
        review.state === 'APPROVED' && review.commit_id === sha);
      // Avoid approving a commit that changed during this poll.
      const { data: current } = await retry(() => github.rest.pulls.get({ ...repo, pull_number: number }));
      if (current.state !== 'open' || current.draft || current.head.sha !== sha) {
        core.summary.addRaw('PR #' + number + ': changed while checking; retry on the next poll.', true);
        continue;
      }
      if (alreadyApproved) {
        core.summary.addRaw('PR #' + number + ': current commit already approved.', true);
      } else {
        await github.rest.pulls.createReview({
          ...repo, pull_number: number, commit_id: sha, event: 'APPROVE',
          body: 'Automated approval for release bump.'
        });
        core.summary.addRaw('PR #' + number + ': approved commit ' + sha + '.', true);
      }

      // Renovate labels only the minor/patch updates eligible under its package rules.
      if (!current.labels.some(label => label.name === 'release-bump-automerge')) {
        core.summary.addRaw('PR #' + number + ': not eligible for automatic merging.', true);
        continue;
      }
      const { data: approved } = await retry(() => github.rest.pulls.get({ ...repo, pull_number: number }));
      if (approved.state !== 'open' || approved.draft || approved.head.sha !== sha) {
        core.summary.addRaw('PR #' + number + ': changed after approval; retry on the next poll.', true);
        continue;
      }
      if (approved.auto_merge) {
        core.summary.addRaw('PR #' + number + ': auto-merge already enabled.', true);
        continue;
      }
      // Use RELEASE_BUMP_TOKEN so the eventual merge triggers push release workflows.
      // GitHub enforces the required reviews and checks before merging.
      if (approved.mergeable_state === 'clean') {
        // GitHub cannot enable auto-merge when the PR is already ready to merge.
        const { data: result } = await retry(() => github.rest.pulls.merge({
          ...repo, pull_number: number, sha, merge_method: 'squash'
        }));
        if (!result.merged) throw new Error(result.message || 'PR could not be merged.');
        core.summary.addRaw('PR #' + number + ': squash merged with RELEASE_BUMP_TOKEN.', true);
        continue;
      }
      await github.graphql(`
        mutation($pullRequestId: ID!) {
          enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, mergeMethod: SQUASH}) {
            pullRequest { id }
          }
        }
      `, { pullRequestId: approved.node_id });
      core.summary.addRaw('PR #' + number + ': enabled squash auto-merge with RELEASE_BUMP_TOKEN.', true);
    } catch (error) {
      failed = true;
      core.error('PR #' + number + ': ' + error.message);
      core.summary.addRaw('PR #' + number + ': processing failed: ' + error.message, true);
    }
  }
  await core.summary.write();
  if (failed) core.setFailed('One or more release-bump PRs could not be processed.');
};
