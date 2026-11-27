import path from 'node:path';

import { ErrorCode, fail } from '../errors.js';

/** Refs git rejects outright, plus `#` and shell-hostile characters. */
const ILLEGAL_BRANCH = /[\s~^:?*[\]\\#]|\.\.|@\{|^-|^\.|\.$|\.lock$|\/\/|^\/|\/$/;

/**
 * Normalizes an issue reference into a branch-safe key token:
 * - `https://acme.atlassian.net/browse/PROJ-482` → `PROJ-482`
 * - `https://github.com/acme/web/issues/42` / `acme/web#42` / `#42` → `42`
 */
export function normalizeBranchKey(rawKey) {
  const text = String(rawKey ?? '').trim();
  const browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/i.exec(text);
  if (browse) return browse[1].toUpperCase();
  const ghUrl = /\/issues\/(\d+)/i.exec(text);
  if (ghUrl) return ghUrl[1];
  const ghRef = /^(?:.+)?#(\d+)$/.exec(text);
  if (ghRef) return ghRef[1];
  return text;
}

/**
 * Normalizes an issue reference for commit messages and PR titles:
 * - `https://acme.atlassian.net/browse/PROJ-482` → `PROJ-482`
 * - `https://github.com/acme/web/issues/42` → `#42`
 * - `acme/web#42` / `#42` / `PROJ-482` → unchanged
 */
export function normalizeCommitKey(rawKey) {
  const text = String(rawKey ?? '').trim();
  const browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/i.exec(text);
  if (browse) return browse[1].toUpperCase();
  const ghUrl = /\/issues\/(\d+)/i.exec(text);
  if (ghUrl) return `#${ghUrl[1]}`;
  return text;
}

/**
 * Fills `{placeholder}` slots and then cleans up after the ones that were empty.
 *
 * Tidying is the point: a template like `{type}({scope}): {key} {subject}` has to
 * degrade to `fix: PROJ-1 subject` when there is no scope, rather than leaving
 * `fix(): PROJ-1 subject` behind. Without this, every optional field has to be
 * baked into a separate template.
 */
export function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) => {
    const value = values[key];
    return value === null || value === undefined ? '' : String(value);
  });
}

export function render(template, values) {
  return fill(template, values)
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    // An empty placeholder leaves a double space beside whatever separator the
    // template put next to it, which is how a dangling " - " is recognized.
    .replace(/\s{2,}([-–|,;])(\s+|$)/g, ' ')
    .replace(/(?<!:)\/{2,}/g, '/')
    .replace(/([-_])\1+/g, '$1')
    .replace(/[\s\-/_]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([:,.])/g, '$1')
    .trim();
}

/**
 * Builds the slug part of a branch name.
 *
 * Returns an empty string for a title with no ASCII words — a Japanese or
 * Chinese summary is a normal case, not an error, and the issue key in the
 * template is enough to identify the branch. Transliterating would produce
 * branch names nobody can map back to the ticket.
 */
export function slugify(text, { words = 5, stripKey = null } = {}) {
  let source = String(text ?? '');
  if (stripKey) {
    source = source.replace(new RegExp(stripKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  }

  return source
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, words)
    .join('-');
}

function mapType(issueType, typeMap) {
  const key = String(issueType ?? '').toLowerCase();
  return typeMap[key] ?? typeMap.default ?? 'feat';
}

/**
 * Branch name for an issue.
 *
 * The prefix comes from a configurable map instead of being fixed. A team that
 * wants every branch under `feature/` sets every entry to `feature`; a team that
 * wants bugs under `fix/` gets that by default.
 */
export function branchName({ issue, conventions, overrides = {} }) {
  const settings = conventions.branch;
  const type = overrides.type ?? mapType(issue.type, settings.typeMap);
  const rawKey = overrides.key ?? issue.key;
  const key = normalizeBranchKey(rawKey);

  const name = render(settings.template, {
    type,
    key,
    slug: overrides.slug ?? slugify(issue.title, { words: settings.slugWords, stripKey: key }),
    ...overrides,
    key,
  });

  const trimmed = name.slice(0, settings.maxLength).replace(/[-/_.]+$/, '');
  if (!trimmed) fail(ErrorCode.INVALID_INPUT, 'the branch template produced an empty name');
  if (ILLEGAL_BRANCH.test(trimmed)) {
    fail(ErrorCode.INVALID_INPUT, `"${trimmed}" is not a valid git branch name`, { branch: trimmed });
  }
  return trimmed;
}

/** Commit subject line. `key` stays in the message so the change is traceable from git alone. */
export function commitMessage({ issue, conventions, scope = null, module = null, subject, overrides = {} }) {
  const settings = conventions.commit;
  const key = normalizeCommitKey(overrides.key ?? issue.key);
  const line = render(settings.template, {
    type: overrides.type ?? mapType(issue.type, settings.typeMap),
    scope,
    module,
    key,
    subject: subject ?? issue.title,
    ...overrides,
    key,
  });

  if (!settings.maxSubjectLength || line.length <= settings.maxSubjectLength) return line;
  return `${line.slice(0, settings.maxSubjectLength - 1).trimEnd()}…`;
}

export function pullRequestTitle({ issue, conventions, scope = null, module = null, subject, overrides = {} }) {
  const key = normalizeCommitKey(overrides.key ?? issue.key);
  return render(conventions.pr.titleTemplate, {
    type: overrides.type ?? mapType(issue.type, conventions.commit.typeMap),
    scope,
    module,
    key,
    subject: subject ?? issue.title,
    ...overrides,
    key,
  });
}

/** Where GitHub and GitLab keep a repository's pull request template. */
export const REPO_TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  '.gitlab/merge_request_templates/Default.md',
];

export const BUILT_IN_PR_BODY = `## Issue
{key} — {ask}
{url}

## Scope
{scope}

## Changes
{changes}
`;

/**
 * Decides which pull request body to write.
 *
 * A repository that ships a template has one for a reason — a compliance
 * checklist, a QA section, a deploy note — and replacing it with our own three
 * headings loses that. So the repo's template wins, and the built-in layout is
 * the fallback for repositories that have none.
 */
export function resolvePrBodySource({ conventions, repoRoot, fs }) {
  if (conventions.pr.bodyTemplate) {
    const templatePath = conventions.pr.bodyTemplate;
    if (!path.isAbsolute(templatePath) && !repoRoot) {
      fail(ErrorCode.CONFIG_INVALID, `conventions.pr.bodyTemplate ("${templatePath}") is relative, and this is not a git repository`);
    }
    const explicit = path.isAbsolute(templatePath) ? templatePath : path.posix.join(repoRoot, templatePath);
    const content = fs.read(explicit);
    if (content === null) {
      fail(ErrorCode.CONFIG_INVALID, `conventions.pr.bodyTemplate points at ${explicit}, which does not exist`);
    }
    return { mode: 'configured', path: templatePath, template: content };
  }

  if (conventions.pr.adoptRepoTemplate && repoRoot) {
    for (const candidate of REPO_TEMPLATE_PATHS) {
      const content = fs.read(path.posix.join(repoRoot, candidate));
      if (content !== null) return { mode: 'repo', path: candidate, template: content };
    }
  }

  return { mode: 'built-in', path: null, template: BUILT_IN_PR_BODY };
}

/**
 * Checks a tracker comment against the configured limits.
 *
 * Returns findings instead of throwing: the caller shows the text to the user
 * for confirmation anyway, and a comment one character over the limit is not
 * worth blocking.
 */
export function checkComment(text, conventions) {
  const body = String(text ?? '').trim();
  const lines = body.split('\n').filter((line) => line.trim() !== '');
  const limits = conventions.comment;
  const violations = [];

  if (lines.length > limits.maxLines) {
    violations.push(`${lines.length} lines, limit is ${limits.maxLines}`);
  }
  if (body.length > limits.maxChars) {
    violations.push(`${body.length} characters, limit is ${limits.maxChars}`);
  }
  for (const phrase of ['please review', 'let me know if', 'feel free to']) {
    if (body.toLowerCase().includes(phrase)) violations.push(`filler phrase: "${phrase}"`);
  }

  return { ok: violations.length === 0, lines: lines.length, chars: body.length, violations };
}

/**
 * Expands a preview-environment URL. `{number}` is the numeric part of the key;
 * `{TICKET_NUMBER}` is accepted for continuity with older configurations.
 *
 * Substitution only — a URL must not go through the tidying rules, which would
 * collapse the `//` in the scheme.
 */
export function testUrl(pattern, issueKey) {
  if (!pattern) return null;
  const number = /(\d+)\s*$/.exec(String(issueKey))?.[1] ?? '';
  return fill(pattern, { key: issueKey, number, TICKET_NUMBER: number });
}
