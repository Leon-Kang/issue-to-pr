import { ErrorCode, brief, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { isAfter, byTimestamp, toUtcIso } from '../time.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

/**
 * GitLab calls it a merge request and has no review-verdict object, so an
 * approval is recovered from the system note that records it. That keeps a
 * timestamp on the verdict, which the approvals endpoint does not provide and
 * which the `--since` cutoff needs.
 */
const APPROVAL_NOTE = /^(approved|unapproved) this merge request$/i;

export function parseMergeRequestUrl(url) {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/(\d+)/.exec(String(url ?? '').trim());
  if (!match) return null;
  const [, host, path, iid] = match;
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return {
    host: host.toLowerCase(),
    owner: segments.slice(0, -1).join('/'),
    name: segments.at(-1),
    slug: segments.join('/'),
    number: Number(iid),
  };
}

function normalizeMergeRequest(raw, host, targetSlug = null) {
  const fromUrl = raw.web_url ? parseMergeRequestUrl(raw.web_url) : null;
  const projectSlug = targetSlug ?? fromUrl?.slug ?? null;
  return {
    provider: 'gitlab',
    host,
    number: raw.iid,
    url: raw.web_url,
    title: raw.title,
    source: raw.source_branch,
    target: raw.target_branch,
    draft: Boolean(raw.draft ?? raw.work_in_progress ?? /^draft:/i.test(raw.title ?? '')),
    state: String(raw.state ?? 'opened').toUpperCase(),
    ...(projectSlug ? { projectSlug } : {}),
  };
}

export function createGitLabHost({ repo, run = defaultRun, cwd } = {}) {
  const host = repo.host;
  const ref = `${host}/${repo.slug}`;
  /** GitLab addresses a project by its URL-encoded full path. */
  const projectId = encodeURIComponent(repo.slug);

  function glab(args, { input, allowFailure = false } = {}) {
    const result = run('glab', args, { cwd, input });
    if (result.code !== 0 && !allowFailure) {
      const detail = brief(result.stderr || result.stdout) || `exit ${result.code}`;
      if (/glab auth login|not authenticated|401/i.test(detail)) {
        fail(ErrorCode.AUTH_REQUIRED, `not authenticated for ${host}. Run: glab auth login --hostname ${host}`, {
          host,
        });
      }
      fail(ErrorCode.API_ERROR, `glab ${args[0]} failed: ${detail}`, { exitCode: result.code });
    }
    return result;
  }

  function glabJson(args, options) {
    const { stdout } = glab(args, options);
    try {
      return JSON.parse(stdout);
    } catch {
      fail(ErrorCode.API_ERROR, `glab ${args.join(' ')} returned output that is not JSON`);
    }
  }

  function apiPages(path) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const batch = glabJson([
        'api',
        '--hostname',
        host,
        `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`,
      ]);
      if (!Array.isArray(batch)) fail(ErrorCode.API_ERROR, `expected a list from ${path}`);
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
    fail(ErrorCode.API_ERROR, `${path} did not stop paginating after ${MAX_PAGES} pages`);
  }

  return {
    provider: 'gitlab',

    capabilities() {
      return { nativeDraft: true, resolvedThreads: true, forkPullRequests: true };
    },

    ensureAuth() {
      if (run('glab', ['auth', 'status', '--hostname', host], { cwd }).code !== 0) {
        fail(ErrorCode.AUTH_REQUIRED, `not logged in to ${host}. Run: glab auth login --hostname ${host}`, {
          host,
        });
      }
      return true;
    },

    viewer() {
      const result = glab(['api', '--hostname', host, 'user'], { allowFailure: true });
      if (result.code !== 0) return null;
      try {
        return JSON.parse(result.stdout).username ?? null;
      } catch {
        return null;
      }
    },

    getRepoMeta({ allowFailure = false } = {}) {
      const result = glab(['api', '--hostname', host, `projects/${projectId}`], { allowFailure });
      if (result.code !== 0) {
        return { isFork: false, upstream: null, defaultBranch: null, permission: null };
      }
      let raw;
      try {
        raw = JSON.parse(result.stdout);
      } catch {
        if (allowFailure) return { isFork: false, upstream: null, defaultBranch: null, permission: null };
        fail(ErrorCode.API_ERROR, `glab api projects/${projectId} returned output that is not JSON`);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { isFork: false, upstream: null, defaultBranch: null, permission: null };
      }
      const parent = raw.forked_from_project
        ? {
            slug: raw.forked_from_project.path_with_namespace,
            owner: raw.forked_from_project.namespace?.full_path ?? null,
            name: raw.forked_from_project.path,
          }
        : null;
      return {
        isFork: Boolean(raw.forked_from_project),
        upstream: parent,
        defaultBranch: raw.default_branch ?? null,
        permission: raw.permissions?.project_access?.access_level ?? null,
      };
    },

    findPullRequest({ sourceBranch, number, url, forkTarget = 'upstream', repoSlug = null } = {}) {
      const target = url ? parseMergeRequestUrl(url) : null;
      if (url && !target) fail(ErrorCode.INVALID_INPUT, `"${url}" is not a merge request URL`);

      const wanted = target?.number ?? number;
      if (wanted) {
        const slug = target?.slug ?? repoSlug ?? repo.slug;
        const targetHost = target?.host ?? host;
        return normalizeMergeRequest(
          glabJson(['mr', 'view', String(wanted), '-R', `${targetHost}/${slug}`, '-F', 'json']),
          targetHost,
          slug,
        );
      }

      if (!sourceBranch) {
        fail(ErrorCode.INVALID_INPUT, 'pass a source branch, a merge request number, or a merge request URL');
      }

      const listIn = (slug) => {
        const list = glabJson([
          'mr',
          'list',
          '-R',
          `${host}/${slug}`,
          '--source-branch',
          sourceBranch,
          '--state',
          'opened',
          '--per-page',
          '1',
          '-F',
          'json',
        ]);
        const items = Array.isArray(list) ? list : (list.merge_requests ?? []);
        return items.length > 0 ? normalizeMergeRequest(items[0], host, slug) : null;
      };

      if (repoSlug) return listIn(repoSlug);

      const meta = this.getRepoMeta({ allowFailure: true });
      if (meta.isFork && meta.upstream && forkTarget === 'upstream') {
        const upstreamMatch = listIn(meta.upstream.slug);
        if (upstreamMatch) return upstreamMatch;
      }

      return listIn(repo.slug);
    },

    createPullRequest({ title, body, source, target, draft = true, forkTarget = 'upstream' }) {
      if (!title) fail(ErrorCode.INVALID_INPUT, 'a merge request title is required');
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
      const targetSlug = toUpstream ? meta.upstream.slug : repo.slug;
      const targetRepoRef = `${host}/${targetSlug}`;

      const existing = this.findPullRequest({ sourceBranch: source, repoSlug: targetSlug });
      if (existing) return { ...existing, alreadyExisted: true, targetRepo: targetRepoRef };

      const args = [
        'mr',
        'create',
        '-R',
        ref,
        '--source-branch',
        source,
        '--target-branch',
        target,
        '--title',
        title,
        '--description',
        body ?? '',
        '--yes',
      ];
      if (draft) args.push('--draft');
      if (toUpstream) args.push('--target-project', meta.upstream.slug);

      glab(args);

      const created = this.findPullRequest({ sourceBranch: source, repoSlug: targetSlug });
      if (!created) fail(ErrorCode.API_ERROR, 'the merge request was created but could not be read back');
      return {
        ...created,
        alreadyExisted: false,
        targetRepo: targetRepoRef,
      };
    },

    listFeedback(pullRequest, { since = null, includeResolved = false, excludeAuthors = [] } = {}) {
      const iid = pullRequest.number;
      const targetProjectId = encodeURIComponent(pullRequest.projectSlug ?? repo.slug);
      const discussions = apiPages(`projects/${targetProjectId}/merge_requests/${iid}/discussions`);

      const items = [];
      for (const discussion of discussions) {
        for (const note of discussion.notes ?? []) {
          const author = note.author?.username ?? 'unknown';
          const createdAt = toUtcIso(note.created_at);

          if (note.system) {
            // Almost every system note is bookkeeping ("assigned to @x"). The
            // approval notes are the exception: they are the closest thing
            // GitLab has to a review verdict.
            const verdict = APPROVAL_NOTE.exec((note.body ?? '').trim());
            if (verdict) {
              items.push({
                kind: 'review',
                author,
                body: note.body,
                url: `${pullRequest.url}#note_${note.id}`,
                createdAt,
                state: verdict[1].toLowerCase() === 'approved' ? 'APPROVED' : 'DISMISSED',
                path: null,
                line: null,
                resolved: false,
              });
            }
            continue;
          }

          const isInline = note.type === 'DiffNote';
          items.push({
            kind: isInline ? 'inline' : 'comment',
            author,
            body: note.body ?? '',
            url: `${pullRequest.url}#note_${note.id}`,
            createdAt,
            state: null,
            path: isInline ? (note.position?.new_path ?? note.position?.old_path ?? null) : null,
            line: isInline ? (note.position?.new_line ?? note.position?.old_line ?? null) : null,
            /** Only resolvable notes can be resolved; the rest are plain comments. */
            resolved: note.resolvable ? Boolean(note.resolved) : false,
          });
        }
      }

      const excluded = new Set(excludeAuthors.filter(Boolean).map((name) => name.toLowerCase()));
      const feedback = items
        .filter((item) => (includeResolved ? true : item.resolved !== true))
        .filter((item) => !excluded.has(item.author.toLowerCase()))
        .filter((item) => isAfter(item.createdAt, since))
        .sort(byTimestamp('createdAt'));

      return { feedback, warnings: [] };
    },

    listChecks(pullRequest) {
      const iid = pullRequest.number;
      const targetProjectId = encodeURIComponent(pullRequest.projectSlug ?? repo.slug);

      const review = { decision: null, mergeState: null };
      const readJson = (path) => {
        const result = glab(['api', '--hostname', host, path], { allowFailure: true });
        if (result.code !== 0) return null;
        try {
          return JSON.parse(result.stdout);
        } catch {
          return null;
        }
      };
      const approvals = readJson(`projects/${targetProjectId}/merge_requests/${iid}/approvals`);
      if (approvals && typeof approvals.approved === 'boolean') {
        review.decision = approvals.approved ? 'APPROVED' : 'REVIEW_REQUIRED';
      }
      const mergeRequest = readJson(`projects/${targetProjectId}/merge_requests/${iid}`);
      review.mergeState = mergeRequest?.detailed_merge_status ?? null;

      const pipelines = glabJson([
        'api',
        '--hostname',
        host,
        `projects/${targetProjectId}/merge_requests/${iid}/pipelines?per_page=5`,
      ]);
      if (!Array.isArray(pipelines) || pipelines.length === 0) {
        return { overall: 'none', checks: [], review };
      }
      const latest = pipelines[0];
      const status = String(latest.status ?? '').toLowerCase();
      const bucket = ['failed', 'canceled'].includes(status)
        ? 'fail'
        : ['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'scheduled'].includes(status)
          ? 'pending'
          : 'pass';
      return {
        overall: bucket,
        review,
        checks: [
          {
            name: `pipeline #${latest.id}`,
            state: status.toUpperCase(),
            bucket,
            url: latest.web_url ?? null,
          },
        ],
      };
    },
  };
}
