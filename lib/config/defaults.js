/**
 * Built-in defaults.
 *
 * Anything team- or company-specific belongs in a repo's `.issue-to-pr.json`,
 * not here. Two absences are deliberate:
 *
 *   repo.targetBranch — null means "ask the remote". There is no fallback value,
 *     because a wrong guess sends a pull request at the wrong base branch and
 *     the mistake is only visible to a reviewer.
 *
 *   commands.*        — null means "detect from the repo". An empty value is not
 *     an error; plenty of projects have no linter.
 */

export const DEFAULT_CONFIG = {
  /** Tracker connections. Credentials and sites are user-level, never repo-level. */
  trackers: [],
  defaultTracker: null,

  repo: {
    remote: 'origin',
    /** null → detect from <remote>/HEAD. Never defaults to a branch name. */
    targetBranch: null,
    /** Optional guard: refuse to act when the remote points at another host. */
    expectedHost: null,
  },

  conventions: {
    branch: {
      template: '{type}/{key}-{slug}',
      /** Issue type → branch prefix. Lowercased keys; `default` is the fallback. */
      typeMap: {
        bug: 'fix',
        defect: 'fix',
        incident: 'fix',
        hotfix: 'hotfix',
        story: 'feature',
        feature: 'feature',
        epic: 'feature',
        improvement: 'feature',
        task: 'chore',
        chore: 'chore',
        docs: 'docs',
        default: 'feature',
      },
      slugWords: 5,
      maxLength: 80,
    },

    commit: {
      template: '{type}({scope}): {key} {subject}',
      /** Issue type → Conventional Commits type. */
      typeMap: {
        bug: 'fix',
        defect: 'fix',
        incident: 'fix',
        hotfix: 'fix',
        story: 'feat',
        feature: 'feat',
        epic: 'feat',
        improvement: 'feat',
        task: 'chore',
        chore: 'chore',
        docs: 'docs',
        default: 'feat',
      },
      maxSubjectLength: 72,
    },

    pr: {
      draft: true,
      /** Path to a body template, relative to the repo root. */
      bodyTemplate: null,
      /**
       * When the repo ships .github/pull_request_template.md (or the GitLab
       * equivalent), fill that in rather than replacing it with our own layout.
       * A team that wrote a template expects to see it in the PR.
       */
      adoptRepoTemplate: true,
      titleTemplate: '{type}({scope}): {key} {subject}',
    },

    comment: {
      /** Tracker comments are status pings, not reports. */
      maxLines: 3,
      maxChars: 200,
    },
  },

  commands: {
    test: null,
    typecheck: null,
    lint: null,
    format: null,
  },

  tracker: {
    /**
     * Moving an issue through its workflow is off by default: in many teams
     * that is the product owner's job, and a surprise transition is hard to undo.
     * Set to a map of { onStart, onPush, onPr } state names to enable.
     */
    transitions: 'off',
  },

  /** Preview-environment URL, with {key} and {number} placeholders. */
  testUrlPattern: null,
};

/**
 * Top-level keys a repository file may set. A repo config arrives with the code
 * and is therefore only as trustworthy as the code — it must not be able to
 * point credentials at a different site or name a command that harvests them.
 */
export const REPO_ALLOWED_KEYS = new Set([
  'repo',
  'defaultTracker',
  'conventions',
  'commands',
  'tracker',
  'testUrlPattern',
]);

/** Field names that are rejected at any depth of a repository config. */
export const REPO_FORBIDDEN_FIELDS = new Set([
  'credentialCommand',
  'token',
  'apiToken',
  'password',
  'email',
  'site',
  'trackers',
]);

/** Environment variable → config path. */
export const ENV_MAP = {
  I2PR_TRACKER: 'defaultTracker',
  I2PR_REMOTE: 'repo.remote',
  I2PR_TARGET_BRANCH: 'repo.targetBranch',
  I2PR_EXPECTED_HOST: 'repo.expectedHost',
  I2PR_TEST_CMD: 'commands.test',
  I2PR_TYPECHECK_CMD: 'commands.typecheck',
  I2PR_LINT_CMD: 'commands.lint',
  I2PR_FORMAT_CMD: 'commands.format',
  I2PR_PR_DRAFT: 'conventions.pr.draft',
  I2PR_TEST_URL_PATTERN: 'testUrlPattern',
};

/** Config paths whose values are booleans, so env strings can be coerced. */
export const BOOLEAN_PATHS = new Set(['conventions.pr.draft', 'conventions.pr.adoptRepoTemplate']);
