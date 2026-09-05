import { ErrorCode, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { detectRepository } from './detect.js';
import { createGitHubHost, parsePullRequestUrl } from './github.js';
import { createGitLabHost, parseMergeRequestUrl } from './gitlab.js';

export { detectRepository, parseRemoteUrl, resolveProvider, knownProvider } from './detect.js';

const FACTORIES = {
  github: createGitHubHost,
  gitlab: createGitLabHost,
};

/** Recognizes a pull request or merge request URL from either provider. */
export function parseAnyReviewUrl(url) {
  const github = parsePullRequestUrl(url);
  if (github) return { ...github, provider: 'github' };
  const gitlab = parseMergeRequestUrl(url);
  if (gitlab) return { ...gitlab, provider: 'gitlab' };
  return null;
}

export function createGitHost({ repo, run = defaultRun, cwd } = {}) {
  const factory = FACTORIES[repo.provider];
  if (!factory) {
    fail(ErrorCode.NOT_SUPPORTED, `provider "${repo.provider}" has no implementation`, {
      provider: repo.provider,
      supported: Object.keys(FACTORIES),
    });
  }
  return factory({ repo, run, cwd });
}

/**
 * Detects the repository and returns it together with its host client.
 *
 * `targetBranch` resolution is explicit here so the reason is visible in the
 * result: a configured value wins, otherwise the remote's own default is used,
 * and if neither exists the caller gets null rather than a guess.
 */
export function openHost({ cwd = process.cwd(), config, run = defaultRun } = {}) {
  const repoConfig = config?.repo ?? {};
  const repo = detectRepository({
    cwd,
    remoteName: repoConfig.remote ?? 'origin',
    expectedHost: repoConfig.expectedHost ?? null,
    hosts: config?.hosts ?? {},
    run,
  });

  const configured = repoConfig.targetBranch ?? null;
  const targetBranch = configured ?? repo.defaultBranch;

  return {
    repo,
    host: createGitHost({ repo, run, cwd }),
    targetBranch,
    targetBranchVia: configured ? 'config' : repo.defaultBranchVia,
  };
}

/**
 * Resolves a pull request from whatever the user supplied — a URL, a number, or
 * nothing at all, in which case the current branch is used.
 *
 * A URL carries its own host and repository, so a link pasted from another
 * project resolves without being in that checkout.
 */
export function resolveReview({ cwd = process.cwd(), config, run = defaultRun, url, number, sourceBranch } = {}) {
  if (url) {
    const parsed = parseAnyReviewUrl(url);
    if (!parsed) fail(ErrorCode.INVALID_INPUT, `"${url}" is not a pull request or merge request URL`);

    const repo = {
      provider: parsed.provider,
      host: parsed.host,
      owner: parsed.owner,
      name: parsed.name,
      slug: parsed.slug,
      remoteName: config?.repo?.remote ?? 'origin',
    };
    const host = createGitHost({ repo, run, cwd });
    return { repo, host, pullRequest: host.findPullRequest({ url }) };
  }

  const opened = openHost({ cwd, config, run });
  const branch = sourceBranch ?? currentBranch({ cwd, run });
  if (!number && !branch) {
    fail(ErrorCode.INVALID_INPUT, 'cannot determine a branch. Pass --source, --pr, or a URL.');
  }

  return {
    ...opened,
    pullRequest: opened.host.findPullRequest(number ? { number } : { sourceBranch: branch }),
    sourceBranch: branch,
  };
}

export function currentBranch({ cwd = process.cwd(), run = defaultRun } = {}) {
  const result = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  if (result.code !== 0) return null;
  const branch = result.stdout.trim();
  return branch && branch !== 'HEAD' ? branch : null;
}

/**
 * Finds branches that already exist for an issue key.
 *
 * The key is matched on a token boundary, so looking for PROJ-1 does not return
 * PROJ-12. A loose glob here makes the agent believe someone already started
 * work, and it may then check out and merge an unrelated branch.
 */
export function findIssueBranches({ cwd = process.cwd(), run = defaultRun, issueKey }) {
  const result = run('git', ['branch', '-a', '--format=%(refname:short)'], { cwd });
  if (result.code !== 0) return [];

  const key = String(issueKey).toLowerCase();
  const boundary = new RegExp(`(^|[^a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');

  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((branch) => boundary.test(branch));
}
