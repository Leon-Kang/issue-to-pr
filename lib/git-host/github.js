import { ErrorCode, brief, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { isAfter, byTimestamp, toUtcIso } from '../time.js';

const PAGE_SIZE = 100;
/** A stop that only trips on a runaway loop; real reviews never come close. */
const MAX_PAGES = 100;

const REVIEW_THREADS_QUERY = `
query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$cursor){
        pageInfo{hasNextPage endCursor}
        nodes{
          id isResolved isOutdated path line
          comments(first:100){
            pageInfo{hasNextPage endCursor}
            nodes{author{login} body url createdAt pullRequestReview{databaseId}}
          }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `
query($id:ID!,$cursor:String){
  node(id:$id){
    ... on PullRequestReviewThread{
      comments(first:100,after:$cursor){
        pageInfo{hasNextPage endCursor}
        nodes{author{login} body url createdAt pullRequestReview{databaseId}}
      }
    }
  }
}`;

export function parsePullRequestUrl(url) {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/(?:pull|pulls)\/(\d+)/.exec(String(url ?? '').trim());
  if (!match) return null;
  const [, host, path, number] = match;
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return {
    host: host.toLowerCase(),
    owner: segments.slice(0, -1).join('/'),
    name: segments.at(-1),
    slug: segments.join('/'),
    number: Number(number),
  };
}

function normalizePullRequest(raw, host, targetRepo = null) {
  const fromUrl = raw.url ? parsePullRequestUrl(raw.url) : null;
  const repoOwner = targetRepo?.owner ?? fromUrl?.owner ?? null;
  const repoName = targetRepo?.name ?? fromUrl?.name ?? null;
  return {
    provider: 'github',
    host,
    number: raw.number,
    url: raw.url,
    title: raw.title,
    source: raw.headRefName,
    target: raw.baseRefName,
    draft: Boolean(raw.isDraft),
    state: String(raw.state ?? 'OPEN').toUpperCase(),
    ...(repoOwner && repoName ? { repoOwner, repoName } : {}),
  };
}

function normalizeLogin(login) {
  return String(login ?? '').replace(/\[bot\]$/i, '').toLowerCase();
}

export function createGitHubHost({ repo, run = defaultRun, cwd } = {}) {
  const host = repo.host;
  const ref = `${host}/${repo.slug}`;

  function gh(args, { input, allowFailure = false, hint } = {}) {
    const result = run('gh', args, { cwd, input });
    if (result.code !== 0 && !allowFailure) {
      const detail = brief(result.stderr || result.stdout) || `exit ${result.code}`;
      if (/gh auth login|not logged|authentication/i.test(detail)) {
        fail(
          ErrorCode.AUTH_REQUIRED,
          `not authenticated for ${host}. Run: gh auth login --hostname ${host} --git-protocol ssh --web`,
          { host },
        );
      }
      fail(ErrorCode.API_ERROR, `gh ${args[0]} failed: ${detail}${hint ? ` — ${hint}` : ''}`, {
        exitCode: result.code,
      });
    }
    return result;
  }

  function ghJson(args, options) {
    const { stdout } = gh(args, options);
    try {
      return JSON.parse(stdout);
    } catch {
      fail(ErrorCode.API_ERROR, `gh ${args.join(' ')} returned output that is not JSON`);
    }
  }

  /** Walks a REST collection to the end. A truncated list would read as silence. */
  function restPages(path) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const batch = ghJson([
        'api',
        '--hostname',
        host,
        `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`,
      ]);
      if (!Array.isArray(batch)) {
        fail(ErrorCode.API_ERROR, `expected a list from ${path}`);
      }
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
    fail(ErrorCode.API_ERROR, `${path} did not stop paginating after ${MAX_PAGES} pages`);
  }

  return {
    provider: 'github',

    capabilities() {
      return { nativeDraft: true, resolvedThreads: true, forkPullRequests: true };
    },

    ensureAuth() {
      const result = run('gh', ['auth', 'status', '--hostname', host], { cwd });
      if (result.code !== 0) {
        fail(
          ErrorCode.AUTH_REQUIRED,
          `not logged in to ${host}. Run: gh auth login --hostname ${host} --git-protocol ssh --web`,
          { host },
        );
      }
      return true;
    },

    /** The authenticated login, used to filter the agent's own comments out of feedback. */
    viewer() {
      const result = gh(['api', '--hostname', host, 'user', '--jq', '.login'], { allowFailure: true });
      return result.code === 0 ? result.stdout.trim() || null : null;
    },

    /**
     * Fork awareness. Without this a pull request from a fork opens inside the
     * fork, where no upstream reviewer will ever see it.
     */
    getRepoMeta({ allowFailure = false } = {}) {
      const result = gh(['repo', 'view', ref, '--json', 'isFork,parent,defaultBranchRef,viewerPermission'], {
        allowFailure,
      });
      if (result.code !== 0) {
        return { isFork: false, upstream: null, defaultBranch: null, permission: null };
      }
      let raw;
      try {
        raw = JSON.parse(result.stdout);
      } catch {
        if (allowFailure) return { isFork: false, upstream: null, defaultBranch: null, permission: null };
        fail(ErrorCode.API_ERROR, `gh repo view ${ref} returned output that is not JSON`);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { isFork: false, upstream: null, defaultBranch: null, permission: null };
      }
      const parent = raw.parent
        ? { owner: raw.parent.owner?.login ?? raw.parent.owner, name: raw.parent.name }
        : null;
      return {
        isFork: Boolean(raw.isFork),
        upstream: parent ? { ...parent, slug: `${parent.owner}/${parent.name}` } : null,
        defaultBranch: raw.defaultBranchRef?.name ?? null,
        permission: raw.viewerPermission ?? null,
      };
    },

    findPullRequest({ sourceBranch, number, url, forkTarget = 'upstream' } = {}) {
      const target = url ? parsePullRequestUrl(url) : null;
      if (url && !target) {
        fail(ErrorCode.INVALID_INPUT, `"${url}" is not a pull request URL`);
      }

      const wanted = target?.number ?? number;
      if (wanted) {
        if (target) {
          const repoRef = `${target.host}/${target.slug}`;
          const raw = ghJson([
            'pr',
            'view',
            String(wanted),
            '--repo',
            repoRef,
            '--json',
            'number,url,title,headRefName,baseRefName,isDraft,state',
          ]);
          return normalizePullRequest(raw, target.host, target);
        }

        const meta = this.getRepoMeta({ allowFailure: true });
        if (meta.isFork && meta.upstream && forkTarget === 'upstream') {
          const upRef = `${host}/${meta.upstream.slug}`;
          const upTry = gh(
            ['pr', 'view', String(wanted), '--repo', upRef, '--json', 'number,url,title,headRefName,baseRefName,isDraft,state'],
            { allowFailure: true },
          );
          if (upTry.code === 0) {
            try {
              return normalizePullRequest(JSON.parse(upTry.stdout), host, meta.upstream);
            } catch {
              // fall through to origin
            }
          }
        }

        const raw = ghJson([
          'pr',
          'view',
          String(wanted),
          '--repo',
          ref,
          '--json',
          'number,url,title,headRefName,baseRefName,isDraft,state',
        ]);
        return normalizePullRequest(raw, host, repo);
      }

      if (!sourceBranch) {
        fail(ErrorCode.INVALID_INPUT, 'pass a source branch, a pull request number, or a pull request URL');
      }

      const meta = this.getRepoMeta({ allowFailure: true });
      if (meta.isFork && meta.upstream && forkTarget === 'upstream') {
        const upRef = `${host}/${meta.upstream.slug}`;
        const upHead = sourceBranch.includes(':') ? sourceBranch : `${repo.owner}:${sourceBranch}`;
        const upList = ghJson([
          'pr',
          'list',
          '--repo',
          upRef,
          '--head',
          upHead,
          '--state',
          'open',
          '--limit',
          '1',
          '--json',
          'number,url,title,headRefName,baseRefName,isDraft,state',
        ]);
        if (upList.length > 0) return normalizePullRequest(upList[0], host, meta.upstream);
      }

      const list = ghJson([
        'pr',
        'list',
        '--repo',
        ref,
        '--head',
        sourceBranch,
        '--state',
        'open',
        '--limit',
        '1',
        '--json',
        'number,url,title,headRefName,baseRefName,isDraft,state',
      ]);
      return list.length > 0 ? normalizePullRequest(list[0], host, repo) : null;
    },

    /**
     * Creates a draft pull request, returning an existing open one instead of
     * opening a duplicate.
     *
     * `forkTarget: 'upstream'` sends the pull request to the parent repository
     * with an `owner:branch` head, which is what a contributor working from a
     * fork means. `'origin'` keeps it inside the fork.
     */
    createPullRequest({ title, body, source, target, draft = true, forkTarget = 'upstream' }) {
      if (!title) fail(ErrorCode.INVALID_INPUT, 'a pull request title is required');
      if (!source) fail(ErrorCode.INVALID_INPUT, 'a source branch is required');
      if (!target) fail(ErrorCode.INVALID_INPUT, 'a target branch is required');

      const pushed = run('git', ['ls-remote', '--exit-code', '--heads', repo.remoteName, source], { cwd });
      if (pushed.code !== 0) {
        fail(
          ErrorCode.BRANCH_NOT_PUSHED,
          `branch "${source}" is not on ${repo.remoteName}. Push it first: git push -u ${repo.remoteName} ${source}`,
          { branch: source },
        );
      }

      const meta = this.getRepoMeta();
      const toUpstream = meta.isFork && meta.upstream && forkTarget === 'upstream';
      const repoRef = toUpstream ? `${host}/${meta.upstream.slug}` : ref;
      const head = toUpstream ? `${repo.owner}:${source}` : source;

      const existing = ghJson([
        'pr',
        'list',
        '--repo',
        repoRef,
        '--head',
        head,
        '--state',
        'open',
        '--limit',
        '1',
        '--json',
        'number,url,title,headRefName,baseRefName,isDraft,state',
      ]);
      const targetMeta = toUpstream ? meta.upstream : repo;
      if (existing.length > 0) {
        return { ...normalizePullRequest(existing[0], host, targetMeta), alreadyExisted: true, targetRepo: repoRef };
      }

      const args = ['pr', 'create', '--repo', repoRef, '--head', head, '--base', target, '--title', title];
      if (draft) args.push('--draft');
      args.push('--body-file', '-');

      const { stdout } = gh(args, { input: body ?? '' });
      const match = /\/pull\/(\d+)/.exec(stdout);
      if (!match) fail(ErrorCode.API_ERROR, 'gh pr create returned no pull request URL');

      const created = ghJson([
        'pr',
        'view',
        match[1],
        '--repo',
        repoRef,
        '--json',
        'number,url,title,headRefName,baseRefName,isDraft,state',
      ]);
      return { ...normalizePullRequest(created, host, targetMeta), alreadyExisted: false, targetRepo: repoRef };
    },

    /**
     * Returns review verdicts, conversation comments and inline comments as one
     * chronological list.
     *
     * Resolved threads and the agent's own comments are dropped by default:
     * re-addressing a settled thread wastes a review round, and quoting your own
     * earlier reply back at the reviewer is noise.
     */
    listFeedback(pullRequest, { since = null, includeResolved = false, excludeAuthors = [] } = {}) {
      const number = pullRequest.number;
      const owner = pullRequest.repoOwner ?? repo.owner;
      const name = pullRequest.repoName ?? repo.name;
      const base = `repos/${owner}/${name}`;
      const warnings = [];

      const conversation = restPages(`${base}/issues/${number}/comments`).map((raw) => ({
        kind: 'comment',
        author: raw.user?.login ?? 'unknown',
        body: raw.body ?? '',
        url: raw.html_url ?? '',
        createdAt: toUtcIso(raw.created_at),
        state: null,
        path: null,
        line: null,
        resolved: false,
      }));

      const reviews = restPages(`${base}/pulls/${number}/reviews`)
        // A bare COMMENTED verdict with no body is the wrapper around inline
        // comments, which are reported separately.
        .filter((raw) => (raw.body ?? '').trim() !== '' || (raw.state ?? '') !== 'COMMENTED')
        .map((raw) => ({
          kind: 'review',
          reviewId: raw.id ?? null,
          author: raw.user?.login ?? 'unknown',
          body: raw.body ?? '',
          url: raw.html_url ?? '',
          createdAt: toUtcIso(raw.submitted_at),
          state: raw.state ?? null,
          path: null,
          line: null,
          resolved: false,
        }));

      const inline = [];
      let threadsAvailable = true;
      let cursor = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const args = [
          'api',
          'graphql',
          '--hostname',
          host,
          '-f',
          `query=${REVIEW_THREADS_QUERY}`,
          '-F',
          `owner=${owner}`,
          '-F',
          `name=${name}`,
          '-F',
          `number=${number}`,
        ];
        if (cursor) args.push('-F', `cursor=${cursor}`);

        const result = gh(args, { allowFailure: true });
        if (result.code !== 0) {
          threadsAvailable = false;
          warnings.push(
            `could not read review threads (${brief(result.stderr || result.stdout, 120)}); resolved state is unknown`,
          );
          break;
        }

        let threads;
        try {
          threads = JSON.parse(result.stdout).data.repository.pullRequest.reviewThreads;
        } catch {
          threadsAvailable = false;
          warnings.push('review thread response was not in the expected shape; resolved state is unknown');
          break;
        }

        for (const thread of threads.nodes ?? []) {
          const allComments = [...(thread.comments?.nodes ?? [])];
          let commentCursor = thread.comments?.pageInfo?.hasNextPage ? thread.comments.pageInfo.endCursor : null;
          let commentPages = 0;
          while (commentCursor && thread.id && commentPages < MAX_PAGES) {
            commentPages += 1;
            const more = gh(
              ['api', 'graphql', '--hostname', host, '-f', `query=${THREAD_COMMENTS_QUERY}`, '-F', `id=${thread.id}`, '-F', `cursor=${commentCursor}`],
              { allowFailure: true },
            );
            if (more.code !== 0) break;
            try {
              const page = JSON.parse(more.stdout).data?.node?.comments;
              allComments.push(...(page?.nodes ?? []));
              commentCursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
            } catch {
              break;
            }
          }

          for (const comment of allComments) {
            inline.push({
              kind: 'inline',
              reviewId: comment.pullRequestReview?.databaseId ?? null,
              author: comment.author?.login ?? 'unknown',
              body: comment.body ?? '',
              url: comment.url ?? '',
              createdAt: toUtcIso(comment.createdAt),
              state: null,
              path: thread.path ?? null,
              line: thread.line ?? null,
              resolved: Boolean(thread.isResolved),
              outdated: Boolean(thread.isOutdated),
            });
          }
        }

        if (!threads.pageInfo?.hasNextPage) break;
        cursor = threads.pageInfo.endCursor;
      }

      if (!threadsAvailable) {
        for (const raw of restPages(`${base}/pulls/${number}/comments`)) {
          inline.push({
            kind: 'inline',
            author: raw.user?.login ?? 'unknown',
            body: raw.body ?? '',
            url: raw.html_url ?? '',
            createdAt: toUtcIso(raw.created_at),
            state: null,
            path: raw.path ?? null,
            line: raw.line ?? raw.original_line ?? null,
            /** null, not false: unknown resolved state must not read as "open". */
            resolved: null,
          });
        }
      }

      // A COMMENTED review is a summary of its inline comments. Once every one
      // of those is resolved the summary is settled too; verdicts are kept.
      const inlineByReview = new Map();
      for (const item of inline) {
        if (item.reviewId == null) continue;
        if (!inlineByReview.has(item.reviewId)) inlineByReview.set(item.reviewId, []);
        inlineByReview.get(item.reviewId).push(item);
      }
      for (const review of reviews) {
        const own = inlineByReview.get(review.reviewId) ?? [];
        if (review.state === 'COMMENTED' && own.length > 0 && own.every((item) => item.resolved === true)) {
          review.resolved = true;
        }
      }

      const excluded = new Set(excludeAuthors.filter(Boolean).map(normalizeLogin));
      const feedback = [...conversation, ...reviews, ...inline]
        .filter((item) => (includeResolved ? true : item.resolved !== true))
        .filter((item) => !excluded.has(normalizeLogin(item.author)))
        .filter((item) => isAfter(item.createdAt, since))
        .sort(byTimestamp('createdAt'));

      return { feedback, warnings };
    },

    /**
     * Reads CI check status for a pull request.
     *
     * `gh pr checks` exits non-zero when checks are failing (1) or pending (8)
     * even though stdout still carries the JSON payload, so exit status alone
     * is not an API error.
     */
    listChecks(pullRequest) {
      const targetHost = pullRequest.host ?? host;
      const owner = pullRequest.repoOwner ?? repo.owner;
      const name = pullRequest.repoName ?? repo.name;
      const repoRef = `${targetHost}/${owner}/${name}`;

      // Green checks plus an "LGTM" comment can still be unmergeable: a comment
      // is not an approval, and a required review keeps the PR blocked.
      const review = { decision: null, mergeState: null };
      const view = gh(
        ['pr', 'view', String(pullRequest.number), '--repo', repoRef, '--json', 'reviewDecision,mergeStateStatus'],
        { allowFailure: true },
      );
      if (view.code === 0) {
        try {
          const parsed = JSON.parse(view.stdout);
          review.decision = parsed?.reviewDecision || null;
          review.mergeState = parsed?.mergeStateStatus || null;
        } catch {
          // Unknown stays null rather than guessing a state.
        }
      }

      const result = gh(
        ['pr', 'checks', String(pullRequest.number), '--repo', repoRef, '--json', 'name,state,bucket,link'],
        { allowFailure: true },
      );

      if ((result.stdout ?? '').trim() === '' && /no checks reported/i.test(result.stderr ?? '')) {
        return { overall: 'none', checks: [], review };
      }

      let raw;
      try {
        raw = JSON.parse(result.stdout);
      } catch {
        const detail = brief(result.stderr || result.stdout) || `exit ${result.code}`;
        fail(ErrorCode.API_ERROR, `gh pr checks failed: ${detail}`, { exitCode: result.code });
      }
      if (!Array.isArray(raw)) {
        fail(ErrorCode.API_ERROR, 'gh pr checks returned output in an unexpected shape');
      }

      const checks = raw.map((item) => ({
        name: item.name ?? 'unnamed',
        state: String(item.state ?? '').toUpperCase(),
        bucket: String(item.bucket ?? '').toLowerCase(),
        url: item.link ?? null,
      }));

      const hasFail = checks.some((c) => c.bucket === 'fail' || c.bucket === 'cancel' || ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(c.state));
      const hasPending = checks.some((c) => c.bucket === 'pending' || ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED'].includes(c.state));
      const overall = checks.length === 0 ? 'none' : hasFail ? 'fail' : hasPending ? 'pending' : 'pass';

      return { overall, checks, review };
    },
  };
}
