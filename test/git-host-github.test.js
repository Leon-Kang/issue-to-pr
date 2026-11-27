import test from 'node:test';
import assert from 'node:assert/strict';

import { createGitHubHost, parsePullRequestUrl } from '../lib/git-host/github.js';
import { createGitLabHost } from '../lib/git-host/gitlab.js';
import { findIssueBranches, findIssueWorktrees, parseAnyReviewUrl } from '../lib/git-host/index.js';

const REPO = {
  provider: 'github',
  host: 'ghe.example.com',
  owner: 'acme',
  name: 'web',
  slug: 'acme/web',
  remoteName: 'origin',
};

const PR_JSON = {
  number: 42,
  url: 'https://ghe.example.com/acme/web/pull/42',
  title: 'fix(nav): PROJ-1 header overlap',
  headRefName: 'fix/PROJ-1-header-overlap',
  baseRefName: 'main',
  isDraft: true,
  state: 'OPEN',
};

/**
 * Records every invocation and answers from `routes`, matched on a substring of
 * the joined argv. Later routes win, so a test can override a default.
 */
function stub(routes = {}) {
  const calls = [];
  const run = (command, args, options) => {
    const key = [command, ...args].join(' ');
    calls.push({ key, command, args, input: options?.input });
    for (const [pattern, response] of Object.entries(routes).reverse()) {
      if (key.includes(pattern)) {
        const value = typeof response === 'function' ? response(calls.length, key) : response;
        return { code: 0, stdout: '', stderr: '', ...value };
      }
    }
    return { code: 0, stdout: '[]', stderr: '' };
  };
  return { run, calls };
}

function inlinePage(count, { from = 0, resolved = false, reviewId = null } = {}) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: Array.from({ length: count }, (_, index) => ({
              isResolved: resolved,
              isOutdated: false,
              path: `src/file${from + index}.js`,
              line: from + index + 1,
              comments: {
                nodes: [
                  {
                    author: { login: 'reviewer' },
                    body: `inline ${from + index}`,
                    url: `https://ghe.example.com/c/${from + index}`,
                    createdAt: '2026-09-05T10:00:00Z',
                    pullRequestReview: reviewId == null ? null : { databaseId: reviewId },
                  },
                ],
              },
            })),
          },
        },
      },
    },
  };
}

test('a pull request URL carries its own host and repository', () => {
  assert.deepEqual(parsePullRequestUrl('https://ghe.example.com/acme/web/pull/42'), {
    host: 'ghe.example.com',
    owner: 'acme',
    name: 'web',
    slug: 'acme/web',
    number: 42,
  });
  assert.equal(parsePullRequestUrl('https://ghe.example.com/acme/web/issues/42'), null);
  assert.equal(parseAnyReviewUrl('https://gitlab.com/g/s/app/-/merge_requests/7').provider, 'gitlab');
  assert.equal(parseAnyReviewUrl('https://github.com/a/b/pull/1').provider, 'github');
});

test('missing gh authentication is reported as AUTH_REQUIRED with the fix', () => {
  const { run } = stub({ 'auth status': { code: 1, stderr: 'You are not logged into any GitHub hosts' } });
  const host = createGitHubHost({ repo: REPO, run });
  assert.throws(() => host.ensureAuth(), {
    code: 'AUTH_REQUIRED',
    message: /gh auth login --hostname ghe\.example\.com/,
  });
});

test('a pull request from a fork targets the upstream repository', () => {
  const { run, calls } = stub({
    'git ls-remote': { code: 0, stdout: 'abc\trefs/heads/feature/x\n' },
    'repo view': {
      stdout: JSON.stringify({
        isFork: true,
        parent: { owner: { login: 'upstream-org' }, name: 'web' },
        defaultBranchRef: { name: 'main' },
      }),
    },
    'pr list': { stdout: '[]' },
    'pr create': { stdout: 'https://ghe.example.com/upstream-org/web/pull/7\n' },
    'pr view': { stdout: JSON.stringify({ ...PR_JSON, number: 7 }) },
  });

  const created = createGitHubHost({ repo: REPO, run }).createPullRequest({
    title: 'fix: something',
    body: 'body',
    source: 'fix/PROJ-1-x',
    target: 'main',
  });

  const create = calls.find((call) => call.key.includes('pr create'));
  assert.ok(create.key.includes('--repo ghe.example.com/upstream-org/web'), 'targets the parent repository');
  assert.ok(create.key.includes('--head acme:fix/PROJ-1-x'), 'head is qualified with the fork owner');
  assert.ok(create.key.includes('--draft'));
  assert.equal(create.input, 'body');
  assert.equal(created.targetRepo, 'ghe.example.com/upstream-org/web');
  assert.equal(created.alreadyExisted, false);
});

test('forkTarget "origin" keeps the pull request inside the fork', () => {
  const { run, calls } = stub({
    'git ls-remote': { code: 0, stdout: 'abc\trefs/heads/x\n' },
    'repo view': { stdout: JSON.stringify({ isFork: true, parent: { owner: { login: 'up' }, name: 'web' } }) },
    'pr list': { stdout: '[]' },
    'pr create': { stdout: 'https://ghe.example.com/acme/web/pull/8\n' },
    'pr view': { stdout: JSON.stringify(PR_JSON) },
  });

  createGitHubHost({ repo: REPO, run }).createPullRequest({
    title: 't',
    source: 'x',
    target: 'main',
    forkTarget: 'origin',
  });

  const create = calls.find((call) => call.key.includes('pr create'));
  assert.ok(create.key.includes('--repo ghe.example.com/acme/web'));
  assert.ok(create.key.includes('--head x'));
});

test('creating a pull request twice returns the first one', () => {
  const { run, calls } = stub({
    'git ls-remote': { code: 0, stdout: 'abc\trefs/heads/x\n' },
    'repo view': { stdout: JSON.stringify({ isFork: false, parent: null }) },
    'pr list': { stdout: JSON.stringify([PR_JSON]) },
  });

  const result = createGitHubHost({ repo: REPO, run }).createPullRequest({
    title: 't',
    source: 'fix/PROJ-1-header-overlap',
    target: 'main',
  });

  assert.equal(result.alreadyExisted, true);
  assert.equal(result.number, 42);
  assert.equal(calls.some((call) => call.key.includes('pr create')), false, 'no duplicate was opened');
});

test('an unpushed branch is refused before any API call', () => {
  const { run, calls } = stub({ 'git ls-remote': { code: 2, stderr: '' } });
  assert.throws(
    () => createGitHubHost({ repo: REPO, run }).createPullRequest({ title: 't', source: 'x', target: 'main' }),
    { code: 'BRANCH_NOT_PUSHED', message: /git push -u origin x/ },
  );
  assert.equal(calls.some((call) => call.command === 'gh'), false);
});

test('a draft can be turned off', () => {
  const { run, calls } = stub({
    'git ls-remote': { code: 0, stdout: 'abc\trefs/heads/x\n' },
    'repo view': { stdout: JSON.stringify({ isFork: false }) },
    'pr list': { stdout: '[]' },
    'pr create': { stdout: 'https://ghe.example.com/acme/web/pull/9\n' },
    'pr view': { stdout: JSON.stringify(PR_JSON) },
  });
  createGitHubHost({ repo: REPO, run }).createPullRequest({
    title: 't',
    source: 'x',
    target: 'main',
    draft: false,
  });
  assert.equal(calls.find((call) => call.key.includes('pr create')).key.includes('--draft'), false);
});

test('feedback pagination runs to the end instead of stopping at one page', () => {
  let graphqlCalls = 0;
  const { run } = stub({
    'issues/42/comments': (_, key) => {
      const page = Number(/[?&]page=(\d+)/.exec(key)?.[1]);
      const comment = (index) => ({
        user: { login: 'reviewer' },
        body: `c${index}`,
        html_url: 'u',
        created_at: '2026-09-05T10:00:00Z',
      });
      if (page === 1) return { stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => comment(i))) };
      if (page === 2) return { stdout: JSON.stringify([comment(100)]) };
      return { stdout: '[]' };
    },
    'pulls/42/reviews': { stdout: '[]' },
    'api graphql': () => {
      graphqlCalls += 1;
      return { stdout: JSON.stringify(inlinePage(0)) };
    },
  });

  const { feedback } = createGitHubHost({ repo: REPO, run }).listFeedback({ number: 42 });
  assert.equal(feedback.length, 101, 'both pages of conversation comments are present');
  assert.equal(graphqlCalls, 1);
});

test('resolved threads and the agent\u2019s own comments are dropped by default', () => {
  const { run } = stub({
    'issues/42/comments': {
      stdout: JSON.stringify([
        { user: { login: 'reviewer' }, body: 'please fix', html_url: 'u1', created_at: '2026-09-05T10:00:00Z' },
        { user: { login: 'my-bot' }, body: 'done', html_url: 'u2', created_at: '2026-09-05T11:00:00Z' },
      ]),
    },
    'pulls/42/reviews': { stdout: '[]' },
    'api graphql': { stdout: JSON.stringify(inlinePage(3, { resolved: true })) },
  });

  const host = createGitHubHost({ repo: REPO, run });
  const filtered = host.listFeedback({ number: 42 }, { excludeAuthors: ['my-bot'] });
  assert.deepEqual(filtered.feedback.map((item) => item.body), ['please fix']);

  const all = host.listFeedback({ number: 42 }, { includeResolved: true });
  assert.equal(all.feedback.filter((item) => item.kind === 'inline').length, 3);
});

test('a bare COMMENTED review verdict is not reported as feedback', () => {
  const { run } = stub({
    'issues/42/comments': { stdout: '[]' },
    'pulls/42/reviews': {
      stdout: JSON.stringify([
        { user: { login: 'r' }, body: '', state: 'COMMENTED', submitted_at: '2026-09-05T10:00:00Z' },
        { user: { login: 'r' }, body: '', state: 'APPROVED', submitted_at: '2026-09-05T10:05:00Z' },
        { user: { login: 'r' }, body: 'needs work', state: 'CHANGES_REQUESTED', submitted_at: '2026-09-05T10:10:00Z' },
      ]),
    },
    'api graphql': { stdout: JSON.stringify(inlinePage(0)) },
  });

  const { feedback } = createGitHubHost({ repo: REPO, run }).listFeedback({ number: 42 });
  assert.deepEqual(feedback.map((item) => item.state), ['APPROVED', 'CHANGES_REQUESTED']);
});

test('a COMMENTED review summary follows its threads; verdicts always stay', () => {
  const thread = (reviewId, isResolved, body) => ({
    isResolved,
    isOutdated: false,
    path: 'a.js',
    line: 1,
    comments: {
      nodes: [{ author: { login: 'r' }, body, url: 'u', createdAt: '2026-09-05T10:00:00Z', pullRequestReview: { databaseId: reviewId } }],
    },
  });
  const { run } = stub({
    'issues/42/comments': { stdout: '[]' },
    'pulls/42/reviews': {
      stdout: JSON.stringify([
        { id: 1, user: { login: 'bot[bot]' }, body: 'settled summary', state: 'COMMENTED', submitted_at: '2026-09-05T09:00:00Z' },
        { id: 2, user: { login: 'bot[bot]' }, body: 'open summary', state: 'COMMENTED', submitted_at: '2026-09-05T09:01:00Z' },
        { id: 3, user: { login: 'r' }, body: 'blocking verdict', state: 'CHANGES_REQUESTED', submitted_at: '2026-09-05T09:02:00Z' },
        { id: 4, user: { login: 'r' }, body: 'plain review comment', state: 'COMMENTED', submitted_at: '2026-09-05T09:03:00Z' },
      ]),
    },
    'api graphql': {
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [thread(1, true, 'fixed'), thread(2, false, 'still open'), thread(3, true, 'addressed')],
              },
            },
          },
        },
      }),
    },
  });

  const { feedback } = createGitHubHost({ repo: REPO, run }).listFeedback({ number: 42 });
  assert.deepEqual(feedback.map((item) => item.body), [
    'open summary',
    'blocking verdict',
    'plain review comment',
    'still open',
  ]);
});

test('the since cutoff compares instants, so a +09:00 commit date keeps UTC feedback', () => {
  const { run } = stub({
    'issues/42/comments': {
      stdout: JSON.stringify([
        { user: { login: 'r' }, body: 'before the commit', html_url: 'u', created_at: '2026-09-05T08:00:00Z' },
        { user: { login: 'r' }, body: 'after the commit', html_url: 'u', created_at: '2026-09-05T10:00:00Z' },
      ]),
    },
    'pulls/42/reviews': { stdout: '[]' },
    'api graphql': { stdout: JSON.stringify(inlinePage(0)) },
  });

  // What `git log -1 --format=%cI` prints in UTC+9 — the same instant as 09:00Z.
  const { feedback } = createGitHubHost({ repo: REPO, run }).listFeedback(
    { number: 42 },
    { since: '2026-09-05T18:00:00+09:00' },
  );
  assert.deepEqual(feedback.map((item) => item.body), ['after the commit']);
});

test('losing the review threads API degrades loudly and marks resolved as unknown', () => {
  const { run } = stub({
    'issues/42/comments': { stdout: '[]' },
    'pulls/42/reviews': { stdout: '[]' },
    'api graphql': { code: 1, stderr: 'GraphQL: Field reviewThreads does not exist' },
    'pulls/42/comments': {
      stdout: JSON.stringify([
        { user: { login: 'r' }, body: 'inline via rest', html_url: 'u', created_at: '2026-09-05T10:00:00Z', path: 'a.js', line: 3 },
      ]),
    },
  });

  const { feedback, warnings } = createGitHubHost({ repo: REPO, run }).listFeedback({ number: 42 });
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].resolved, null, 'unknown, not false');
  assert.equal(feedback[0].path, 'a.js');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /resolved state is unknown/);
});

test('feedback is returned in chronological order across all three kinds', () => {
  const { run } = stub({
    'issues/42/comments': {
      stdout: JSON.stringify([{ user: { login: 'r' }, body: 'second', html_url: 'u', created_at: '2026-09-05T10:00:00Z' }]),
    },
    'pulls/42/reviews': {
      stdout: JSON.stringify([{ user: { login: 'r' }, body: 'third', state: 'CHANGES_REQUESTED', submitted_at: '2026-09-05T11:00:00Z' }]),
    },
    'api graphql': {
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    isResolved: false,
                    path: 'a.js',
                    line: 1,
                    comments: { nodes: [{ author: { login: 'r' }, body: 'first', url: 'u', createdAt: '2026-09-05T09:00:00Z' }] },
                  },
                ],
              },
            },
          },
        },
      }),
    },
  });

  const { feedback } = createGitHubHost({ repo: REPO, run }).listFeedback({ number: 42 });
  assert.deepEqual(feedback.map((item) => item.body), ['first', 'second', 'third']);
});

test('branch lookup for PROJ-1 does not match PROJ-12', () => {
  const run = () => ({
    code: 0,
    stdout: [
      'fix/PROJ-1-header-overlap',
      'feature/PROJ-12-avatars',
      'remotes/origin/fix/PROJ-1-header-overlap',
      'chore/PROJ-123-cleanup',
      'main',
    ].join('\n'),
    stderr: '',
  });

  assert.deepEqual(findIssueBranches({ run, issueKey: 'PROJ-1' }), [
    'fix/PROJ-1-header-overlap',
    'remotes/origin/fix/PROJ-1-header-overlap',
  ]);
  assert.deepEqual(findIssueBranches({ run, issueKey: 'PROJ-12' }), ['feature/PROJ-12-avatars']);
  assert.deepEqual(findIssueBranches({ run, issueKey: 'PROJ-9' }), []);
});

test('fork findPullRequest looks in upstream and routes feedback and checks there', () => {
  const { run, calls } = stub({
    'repo view': {
      stdout: JSON.stringify({
        isFork: true,
        parent: { owner: { login: 'upstream-org' }, name: 'web' },
      }),
    },
    'pr list': (_, key) => ({
      stdout: key.includes('upstream-org/web') && key.includes('--head acme:fix/PROJ-1-header-overlap')
        ? JSON.stringify([{ ...PR_JSON, number: 77, url: 'https://ghe.example.com/upstream-org/web/pull/77' }])
        : '[]',
    }),
    'repos/upstream-org/web/issues/77/comments': { stdout: '[]' },
    'repos/upstream-org/web/pulls/77/reviews': {
      stdout: JSON.stringify([
        { id: 500, user: { login: 'review-bot[bot]' }, body: 'found 1 issue', state: 'COMMENTED', submitted_at: '2026-09-05T10:00:00Z' },
      ]),
    },
    'api graphql': { stdout: JSON.stringify(inlinePage(1, { resolved: true, reviewId: 500 })) },
    'pr checks': { code: 8, stdout: JSON.stringify([{ name: 'build', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://ci/1' }]) },
    'pr view 77': { stdout: JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' }) },
  });

  const host = createGitHubHost({ repo: REPO, run });
  const pr = host.findPullRequest({ sourceBranch: 'fix/PROJ-1-header-overlap' });
  assert.equal(pr.number, 77);
  assert.equal(pr.repoOwner, 'upstream-org');

  const { feedback } = host.listFeedback(pr);
  assert.equal(feedback.length, 0, 'a review summary whose only thread is resolved is dropped');

  const checks = host.listChecks(pr);
  assert.equal(checks.overall, 'pending');
  assert.deepEqual(checks.review, { decision: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' }, 'a comment is not an approval');
  assert.ok(calls.some((c) => c.key.includes('pr checks 77 --repo ghe.example.com/upstream-org/web')));
});

test('GitLab fork createPullRequest checks and reads back from upstream', () => {
  let created = false;
  const { run } = stub({
    'git ls-remote': { code: 0, stdout: 'abc\trefs/heads/fix/PROJ-1\n' },
    'projects/acme%2Fweb': {
      stdout: JSON.stringify({
        forked_from_project: { path_with_namespace: 'upstream-org/web', namespace: { full_path: 'upstream-org' }, path: 'web' },
      }),
    },
    'mr list': (_, key) => ({
      stdout:
        created && key.includes('-R gitlab.example.com/upstream-org/web')
          ? JSON.stringify([{ iid: 9, web_url: 'https://gitlab.example.com/upstream-org/web/-/merge_requests/9', title: 't', source_branch: 'fix/PROJ-1', target_branch: 'main', draft: true, state: 'opened' }])
          : '[]',
    }),
    'mr create': () => {
      created = true;
      return { code: 0, stdout: 'https://gitlab.example.com/upstream-org/web/-/merge_requests/9\n' };
    },
  });

  const gl = createGitLabHost({ repo: { ...REPO, provider: 'gitlab', host: 'gitlab.example.com' }, run });
  const mr = gl.createPullRequest({ title: 't', body: 'b', source: 'fix/PROJ-1', target: 'main' });
  assert.equal(mr.number, 9);
  assert.equal(mr.projectSlug, 'upstream-org/web');
});

test('findIssueWorktrees locates an active worktree and GitHub #N keys match branches', () => {
  const run = (cmd, args) => {
    if (args[0] === 'worktree') {
      return {
        code: 0,
        stdout: [
          'worktree /work/app',
          'HEAD 111',
          'branch refs/heads/main',
          '',
          'worktree /work/app-PROJ-1',
          'HEAD 222',
          'branch refs/heads/feature/PROJ-1-login',
        ].join('\n'),
        stderr: '',
      };
    }
    return { code: 0, stdout: 'fix/42-header\nfix/420-other\n', stderr: '' };
  };

  assert.deepEqual(findIssueWorktrees({ run, issueKey: 'PROJ-1' }), [
    { path: '/work/app-PROJ-1', head: '222', branch: 'feature/PROJ-1-login' },
  ]);
  assert.deepEqual(findIssueBranches({ run, issueKey: 'acme/web#42' }), ['fix/42-header']);
});
