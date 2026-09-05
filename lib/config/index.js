import { ErrorCode, fail } from '../errors.js';
import { resolveConfig, getPath, REPO_CONFIG_FILE } from './load.js';

export { resolveConfig, findRepoRoot, globalConfigPath, sanitizeRepoConfig, REPO_CONFIG_FILE, REPO_LOCAL_CONFIG_FILE } from './load.js';
export { DEFAULT_CONFIG } from './defaults.js';

/** `PROJ-123` → `PROJ`. Returns null for keys that carry no project prefix. */
export function projectOf(issueKey) {
  const match = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(String(issueKey ?? '').trim());
  return match ? match[1].toUpperCase() : null;
}

/**
 * Picks the tracker connection to use.
 *
 * Order: an explicit id, then the project prefix of the issue key, then the
 * configured default, then the only configured tracker. Ambiguity is an error —
 * guessing between two Jira sites would post a comment on the wrong ticket.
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
  }

  if (config.defaultTracker) {
    return selectTracker(config, { id: config.defaultTracker });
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
