import { ErrorCode, fail } from '../errors.js';
import { resolveConfig, getPath, REPO_CONFIG_FILE } from './load.js';

export { resolveConfig, findRepoRoot, globalConfigPath, sanitizeRepoConfig, REPO_CONFIG_FILE, REPO_LOCAL_CONFIG_FILE } from './load.js';
export { DEFAULT_CONFIG } from './defaults.js';

/**
 * Extracts a Jira key (and optional hostname) from `PROJ-123` or a `/browse/PROJ-123` URL.
 */
export function parseJiraKey(input) {
  const value = String(input ?? '').trim();
  const url = /^https?:\/\/([^/]+)\/(?:.+\/)?browse\/([A-Za-z][A-Za-z0-9_]*)-\d+/i.exec(value);
  if (url) {
    const keyMatch = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/i.exec(value);
    return { host: url[1].toLowerCase(), key: keyMatch[1].toUpperCase() };
  }
  const bare = /^([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(value);
  if (bare) return { host: null, key: bare[1].toUpperCase() };
  return null;
}

function parseGitHubIssueInput(input) {
  const value = String(input ?? '').trim();
  const url = /^https?:\/\/([^/]+)\/([^?#]+?)\/issues\/(\d+)/i.exec(value);
  if (url) return { host: url[1].toLowerCase(), repo: url[2].replace(/^\/+|\/+$/g, ''), number: Number(url[3]) };
  const qualified = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(value);
  if (qualified) return { host: null, repo: qualified[1], number: Number(qualified[2]) };
  const bare = /^#(\d+)$/.exec(value);
  if (bare) return { host: null, repo: null, number: Number(bare[1]) };
  return null;
}

/** `PROJ-123` (or `/browse/PROJ-123`) → `PROJ`. Returns null for keys that carry no project prefix. */
export function projectOf(issueKey) {
  const jira = parseJiraKey(issueKey);
  if (!jira) return null;
  return jira.key.split('-')[0].toUpperCase();
}

function hostOfSite(site) {
  try {
    return new URL(String(site)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Picks the tracker connection to use.
 *
 * Order: an explicit id, then an unambiguous URL/key shape (GitHub `#N` vs Jira
 * `/browse/PROJ-N` or `PROJ` prefix), then the configured default, then the
 * only configured tracker. Ambiguity is an error — guessing between two Jira
 * sites would post a comment on the wrong ticket.
 */
export function selectTracker(config, { id = null, issueKey = null } = {}) {
  const trackers = config.trackers ?? [];

  if (id) {
    const found = trackers.find((tracker) => tracker.id === id);
    if (!found) {
      fail(ErrorCode.CONFIG_MISSING, `no tracker named "${id}" is configured`, {
        id,
        configured: trackers.map((tracker) => tracker.id),
      });
    }
    return found;
  }

  if (trackers.length === 0) {
    fail(
      ErrorCode.CONFIG_MISSING,
      'no tracker is configured. Add one to the user config with "i2pr config init".',
    );
  }

  const ghRef = parseGitHubIssueInput(issueKey);
  if (ghRef) {
    const ghTrackers = trackers.filter((tracker) => tracker.type === 'github-issues');
    if (ghRef.host) {
      const byHostAndRepo = ghTrackers.filter(
        (tracker) =>
          (tracker.host ?? 'github.com').toLowerCase() === ghRef.host &&
          (!tracker.repo || tracker.repo.toLowerCase() === ghRef.repo.toLowerCase()),
      );
      if (byHostAndRepo.length === 1) return byHostAndRepo[0];
    }
    if (ghRef.repo) {
      const byRepo = ghTrackers.filter(
        (tracker) => tracker.repo && tracker.repo.toLowerCase() === ghRef.repo.toLowerCase(),
      );
      if (byRepo.length === 1) return byRepo[0];
    }
    if (ghTrackers.length === 1) return ghTrackers[0];
    if (ghTrackers.length === 0) {
      fail(
        ErrorCode.CONFIG_MISSING,
        `"${issueKey}" is a GitHub Issues reference, and no "github-issues" tracker is configured.`,
        { issueKey, trackers: trackers.map((tracker) => tracker.id) },
      );
    }
    fail(
      ErrorCode.CONFIG_MISSING,
      `cannot tell which GitHub Issues tracker to use for "${issueKey}". Pass --tracker ID.`,
      { issueKey, trackers: ghTrackers.map((tracker) => tracker.id) },
    );
  }

  const jiraRef = parseJiraKey(issueKey);
  if (jiraRef?.host) {
    const bySite = trackers.filter((tracker) => hostOfSite(tracker.site) === jiraRef.host);
    if (bySite.length === 1) return bySite[0];
  }

  const project = projectOf(issueKey);
  if (project) {
    const matches = trackers.filter((tracker) =>
      (tracker.projects ?? []).some((candidate) => String(candidate).toUpperCase() === project),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      fail(ErrorCode.CONFIG_INVALID, `project ${project} is claimed by more than one tracker`, {
        project,
        trackers: matches.map((tracker) => tracker.id),
      });
    }

    // When a Jira site coexists with GitHub Issues and only one non-GitHub
    // tracker exists, a `PROJ-123` key belongs to it even if `projects` was omitted.
    const nonGitHub = trackers.filter((tracker) => tracker.type !== 'github-issues');
    if (nonGitHub.length === 1 && nonGitHub.length < trackers.length) {
      return nonGitHub[0];
    }
  }

  if (config.defaultTracker) {
    const fallback = selectTracker(config, { id: config.defaultTracker });
    if (!(project && fallback.type === 'github-issues')) {
      return fallback;
    }
  }
  if (trackers.length === 1) return trackers[0];

  fail(
    ErrorCode.CONFIG_MISSING,
    `cannot tell which tracker to use for ${issueKey ?? 'this request'}. Set "defaultTracker", or list the project under a tracker's "projects".`,
    { trackers: trackers.map((tracker) => tracker.id) },
  );
}

/**
 * Reads a required setting, failing with the file the user should edit rather
 * than with an internal path expression.
 */
export function require_(resolved, dotted, hint) {
  const value = getPath(resolved.config, dotted);
  if (value === null || value === undefined || value === '') {
    fail(ErrorCode.CONFIG_MISSING, `${dotted} is not set. ${hint}`, {
      path: dotted,
      repoConfig: resolved.repoRoot ? `${resolved.repoRoot}/${REPO_CONFIG_FILE}` : null,
    });
  }
  return value;
}

/** Flattens the resolved config into `path\tvalue\tsource` rows for `config show`. */
export function explain(resolved) {
  const rows = [];
  const walk = (node, trail) => {
    for (const [key, value] of Object.entries(node)) {
      const dotted = trail ? `${trail}.${key}` : key;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, dotted);
      } else {
        rows.push({ path: dotted, value, source: resolved.provenance[dotted] ?? '<defaults>' });
      }
    }
  };
  walk(resolved.config, '');
  return rows;
}
