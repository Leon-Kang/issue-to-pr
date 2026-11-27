import { ErrorCode, brief, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { toUtcIso, isAfter, byTimestamp } from '../time.js';

/**
 * GitHub Issues as a tracker.
 *
 * GitHub has no priority field and, for most repositories, no type field, so
 * both are read from labels. The label conventions differ per project, which is
 * why the prefixes are configurable rather than guessed once and hardcoded.
 */
const DEFAULT_TYPE_LABELS = {
  bug: 'Bug',
  defect: 'Bug',
  enhancement: 'Story',
  feature: 'Story',
  documentation: 'Docs',
  chore: 'Task',
};

export function parseIssueRef(input, fallbackRepo = null) {
  const value = String(input ?? '').trim();

  const url = /^https?:\/\/([^/]+)\/(.+?)\/issues\/(\d+)/.exec(value);
  if (url) {
    const segments = url[2].split('/').filter(Boolean);
    return { host: url[1].toLowerCase(), repo: segments.join('/'), number: Number(url[3]) };
  }

  const qualified = /^(.+?)#(\d+)$/.exec(value);
  if (qualified) return { host: null, repo: qualified[1], number: Number(qualified[2]) };

  const bare = /^#?(\d+)$/.exec(value);
  if (bare) {
    if (!fallbackRepo) {
      fail(ErrorCode.INVALID_INPUT, `"${value}" needs a repository, e.g. owner/repo#${bare[1]}`);
    }
    return { host: null, repo: fallbackRepo, number: Number(bare[1]) };
  }

  fail(ErrorCode.INVALID_INPUT, `"${value}" is not a GitHub issue reference`);
}

export function createGitHubIssuesTracker({ tracker, repo = null, run = defaultRun, cwd } = {}) {
  const host = tracker.host ?? repo?.host ?? 'github.com';
  const defaultRepo = tracker.repo ?? repo?.slug ?? null;
  const typeLabels = { ...DEFAULT_TYPE_LABELS, ...(tracker.typeLabels ?? {}) };
  const priorityPrefixes = tracker.priorityLabelPrefixes ?? ['priority/', 'priority:', 'P'];

  function gh(args, { input, allowFailure = false } = {}) {
    const result = run('gh', args, { cwd, input });
    if (result.code !== 0 && !allowFailure) {
      const detail = brief(result.stderr || result.stdout);
      if (/auth login|not logged/i.test(detail)) {
        fail(ErrorCode.AUTH_REQUIRED, `not authenticated for ${host}. Run: gh auth login --hostname ${host}`);
      }
      fail(ErrorCode.API_ERROR, `gh ${args[0]} failed: ${detail}`);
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

  function labelNames(raw) {
    return (raw.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name));
  }

  function typeOf(raw) {
    if (raw.issueType?.name) return raw.issueType.name;
    for (const label of labelNames(raw)) {
      const mapped = typeLabels[label.toLowerCase()];
      if (mapped) return mapped;
    }
    return 'Task';
  }

  function priorityOf(raw) {
    for (const label of labelNames(raw)) {
      for (const prefix of priorityPrefixes) {
        if (label.toLowerCase().startsWith(prefix.toLowerCase())) return label;
      }
    }
    return null;
  }

  /**
   * GitHub embeds images as markdown, so attachments are recovered from the body.
   * They are not marked readable: this tracker has no download path, and images
   * in a private repository need a browser session that `gh` does not provide.
   */
  function imagesIn(text) {
    const anchors = [];
    const pattern = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
    let match;
    while ((match = pattern.exec(String(text ?? ''))) !== null) {
      const url = match[2];
      anchors.push({
        filename: match[1] || url.split('/').pop(),
        url,
        readable: false,
        precedingText: String(text).slice(Math.max(0, match.index - 200), match.index).trim().slice(-200),
      });
    }
    return anchors;
  }

  function refFor(input) {
    const parsed = parseIssueRef(input, defaultRepo);
    return { ...parsed, repo: parsed.repo ?? defaultRepo, repoRef: `${host}/${parsed.repo ?? defaultRepo}` };
  }

  return {
    type: 'github-issues',
    id: tracker.id,
    site: `https://${host}`,

    capabilities() {
      return { transitions: false, attachmentDownload: false, deployment: 'github' };
    },

    async listIssues({ query, limit = 20 } = {}) {
      if (!defaultRepo) {
        fail(ErrorCode.CONFIG_MISSING, `tracker "${tracker.id}" needs a "repo", or run inside a GitHub checkout`);
      }
      const args = [
        'issue',
        'list',
        '--repo',
        `${host}/${defaultRepo}`,
        '--state',
        'open',
        '--limit',
        String(limit),
        '--json',
        'number,title,labels,state,updatedAt,url,assignees',
      ];
      if (query) args.push('--search', query);
      else args.push('--assignee', '@me');

      return ghJson(args).map((raw) => ({
        key: `${defaultRepo}#${raw.number}`,
        title: raw.title,
        type: typeOf(raw),
        priority: priorityOf(raw),
        status: raw.state,
        statusCategory: raw.state?.toUpperCase() === 'CLOSED' ? 'done' : 'indeterminate',
        updatedAt: toUtcIso(raw.updatedAt),
        url: raw.url,
      }));
    },

    async getIssue(key, { comments = true } = {}) {
      const ref = refFor(key);
      const fields = [
        'number',
        'title',
        'body',
        'labels',
        'state',
        'assignees',
        'author',
        'url',
        'createdAt',
        'updatedAt',
        ...(comments ? ['comments'] : []),
      ];
      const raw = ghJson(['issue', 'view', String(ref.number), '--repo', ref.repoRef, '--json', fields.join(',')]);

      const commentList = (raw.comments ?? []).map((item, index) => ({
        id: String(item.id ?? index),
        author: item.author?.login ?? 'unknown',
        body: item.body ?? '',
        createdAt: toUtcIso(item.createdAt),
        updatedAt: toUtcIso(item.updatedAt ?? item.createdAt),
        anchors: imagesIn(item.body),
      }));

      const bodyImages = imagesIn(raw.body);

      return {
        ref: { tracker: tracker.id, key: `${ref.repo}#${raw.number}`, url: raw.url },
        key: `${ref.repo}#${raw.number}`,
        title: raw.title,
        body: raw.body ?? '',
        environment: '',
        customFields: [],
        type: typeOf(raw),
        priority: priorityOf(raw),
        status: raw.state,
        statusCategory: raw.state?.toUpperCase() === 'CLOSED' ? 'done' : 'indeterminate',
        assignee: raw.assignees?.[0]?.login ?? null,
        reporter: raw.author?.login ?? null,
        labels: labelNames(raw),
        components: [],
        parent: null,
        subtasks: [],
        links: [],
        attachments: bodyImages.map((image) => ({
          filename: image.filename,
          url: image.url,
          mimeType: null,
          readable: false,
        })),
        attachmentAnchors: [
          ...bodyImages.map((image) => ({ ...image, location: 'description' })),
          ...commentList.flatMap((comment) =>
            comment.anchors.map((anchor) => ({ ...anchor, location: `comment:${comment.id}` })),
          ),
        ],
        comments: commentList,
        createdAt: toUtcIso(raw.createdAt),
        updatedAt: toUtcIso(raw.updatedAt),
        url: raw.url,
      };
    },

    async listComments(key, { since = null } = {}) {
      const issue = await this.getIssue(key, { comments: true });
      return issue.comments.filter((comment) => isAfter(comment.createdAt, since)).sort(byTimestamp('createdAt'));
    },

    async addComment(key, body) {
      const text = String(body ?? '').trim();
      if (!text) fail(ErrorCode.INVALID_INPUT, 'the comment body is empty');
      const ref = refFor(key);
      const { stdout } = gh(
        ['issue', 'comment', String(ref.number), '--repo', ref.repoRef, '--body-file', '-'],
        { input: text },
      );
      return { id: null, url: stdout.trim() };
    },

    async transitionIssue() {
      fail(
        ErrorCode.NOT_SUPPORTED,
        'GitHub Issues has no workflow states beyond open and closed; close the issue from the pull request instead.',
      );
    },
  };
}
