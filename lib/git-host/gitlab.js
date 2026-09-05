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

function normalizeMergeRequest(raw, host) {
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

    getRepoMeta() {
      const raw = glabJson(['api', '--hostname', host, `projects/${projectId}`]);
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

    findPullRequest({ sourceBranch, number, url } = {}) {
      const target = url ? parseMergeRequestUrl(url) : null;
      if (url && !target) fail(ErrorCode.INVALID_INPUT, `"${url}" is not a merge request URL`);

      const wanted = target?.number ?? number;
      if (wanted) {
        const repoRef = target ? `${target.host}/${target.slug}` : ref;
        return normalizeMergeRequest(
          glabJson(['mr', 'view', String(wanted), '-R', repoRef, '-F', 'json']),
          target?.host ?? host,
        );
      }

      if (!sourceBranch) {
        fail(ErrorCode.INVALID_INPUT, 'pass a source branch, a merge request number, or a merge request URL');
      }

      const list = glabJson([
        'mr',
        'list',
        '-R',
        ref,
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
      return items.length > 0 ? normalizeMergeRequest(items[0], host) : null;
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

      const existing = this.findPullRequest({ sourceBranch: source });
      if (existing) return { ...existing, alreadyExisted: true, targetRepo: ref };

      const meta = this.getRepoMeta();
      const toUpstream = meta.isFork && meta.upstream && forkTarget === 'upstream';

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

      const created = this.findPullRequest({ sourceBranch: source });
      if (!created) fail(ErrorCode.API_ERROR, 'the merge request was created but could not be read back');
      return {
        ...created,
        alreadyExisted: false,
        targetRepo: toUpstream ? `${host}/${meta.upstream.slug}` : ref,
      };
    },

    listFeedback(pullRequest, { since = null, includeResolved = false, excludeAuthors = [] } = {}) {
      const iid = pullRequest.number;
      const discussions = apiPages(`projects/${projectId}/merge_requests/${iid}/discussions`);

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
  };
}
