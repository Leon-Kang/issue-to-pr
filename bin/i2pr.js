#!/usr/bin/env node
/**
 * Thin CLI over lib/. Text in, text out, --format json everywhere, never
 * interactive: an agent has no way to answer a prompt.
 *
 * This file deliberately holds no logic beyond argument shuffling and printing.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { ErrorCode, IssueToPrError, redact } from '../lib/errors.js';
import { parseArgs, validateFlags } from '../lib/cli-args.js';
import { resolveConfig, explain, globalConfigPath } from '../lib/config/index.js';
import {
  openHost,
  resolveReview,
  currentBranch,
  findIssueBranches,
  findIssueWorktrees,
} from '../lib/git-host/index.js';
import { openTracker, summarizeIntel } from '../lib/tracker/index.js';
import {
  branchName,
  commitMessage,
  pullRequestTitle,
  resolvePrBodySource,
  checkComment,
  testUrl,
} from '../lib/conventions/index.js';
import { detectToolchain } from '../lib/toolchain/index.js';

const USAGE = `i2pr — issue tracker to pull request, provider-agnostic

USAGE
  i2pr config init --id NAME --type jira|github-issues [--site URL] [--email E]
                   [--token-env VAR] [--repo OWNER/REPO] [--projects A,B] [--default] [--force]
  i2pr config show                 [--format text|json]
  i2pr repo detect                 [--format text|json]
  i2pr toolchain detect            [--format text|json]
  i2pr branches --key KEY          [--format text|json]

  i2pr issue list                  [--query Q] [--limit N] [--tracker ID]
  i2pr issue get KEY|URL           [--no-comments] [--download DIR] [--tracker ID]
  i2pr issue comment KEY|URL       --body TEXT | --body-file PATH|- [--dry-run]
  i2pr issue transition KEY|URL TO [--dry-run]

  i2pr pr find                     [--source BRANCH | --pr NUMBER|URL]
  i2pr pr create --title T --source BRANCH [--target B] [--body TEXT | --body-file PATH|-]
                 [--no-draft] [--dry-run]
  i2pr pr feedback                 [--source BRANCH | --pr NUMBER|URL] [--since ISO8601]
                                   [--include-resolved] [--include-self]
  i2pr pr checks                   [--source BRANCH | --pr NUMBER|URL]

  i2pr convention branch --key KEY --type TYPE --summary TEXT
  i2pr convention commit --key KEY --type TYPE --subject TEXT [--scope S] [--module M]
  i2pr convention pr-body
  i2pr convention check-comment    --body TEXT | --body-file PATH|-
  i2pr convention test-url --key KEY

OPTIONS
  --format text|json    Output format (default: text)
  --set path=value      Override any config value, e.g. --set repo.targetBranch=main
  --cwd PATH            Run as if in this directory
  -h, --help            Show help (global, or for one subcommand)

EXAMPLES
  i2pr repo detect --format json
  i2pr issue list --limit 10
  i2pr issue get PROJ-482 --download /tmp/i2pr-PROJ-482
  i2pr pr feedback --since "$(git log -1 --format=%cI)"
  i2pr pr checks --pr 42
  i2pr pr create --title "fix(web): PROJ-482 keep actions visible" \\
                 --source fix/PROJ-482-actions --body-file -
`;

const COMMAND_SPECS = {
  'config init': {
    flags: ['id', 'type', 'site', 'deployment', 'email', 'token-env', 'projects', 'host', 'repo', 'default', 'force', 'dry-run'],
    usage: 'i2pr config init --id NAME --type jira|github-issues [--site URL] [--email E] [--token-env VAR] [--projects A,B] [--repo OWNER/REPO] [--default] [--force]',
    examples: [
      'i2pr config init --id acme --type jira --site https://acme.atlassian.net --email you@acme.test --token-env ACME_TOKEN --projects PROJ,DFT',
      'i2pr config init --id oss --type github-issues --repo owner/repo',
    ],
  },
  'config show': {
    flags: [],
    usage: 'i2pr config show [--format text|json]',
    examples: ['i2pr config show', 'i2pr config show --format json'],
  },
  'repo detect': {
    flags: [],
    usage: 'i2pr repo detect [--format text|json]',
    examples: ['i2pr repo detect', 'i2pr repo detect --format json'],
  },
  'toolchain detect': {
    flags: [],
    usage: 'i2pr toolchain detect [--format text|json]',
    examples: ['i2pr toolchain detect', 'i2pr toolchain detect --format json'],
  },
  branches: {
    flags: ['key'],
    usage: 'i2pr branches --key KEY [--format text|json]',
    examples: ['i2pr branches --key PROJ-482', 'i2pr branches --key owner/repo#42 --format json'],
  },
  'issue list': {
    flags: ['query', 'limit', 'tracker'],
    usage: 'i2pr issue list [--query Q] [--limit N] [--tracker ID] [--format text|json]',
    examples: ['i2pr issue list --limit 10', 'i2pr issue list --tracker acme --format json'],
  },
  'issue get': {
    flags: ['comments', 'download', 'tracker'],
    usage: 'i2pr issue get KEY|URL [--no-comments] [--download DIR] [--tracker ID] [--format text|json]',
    examples: ['i2pr issue get PROJ-482', 'i2pr issue get PROJ-482 --download /tmp/i2pr-PROJ-482'],
  },
  'issue comment': {
    flags: ['body', 'body-file', 'tracker', 'dry-run'],
    usage: 'i2pr issue comment KEY|URL (--body TEXT | --body-file PATH|-) [--tracker ID] [--dry-run]',
    examples: ["printf 'Fixed: overlap.\\nPR: https://.../pull/12\\n' | i2pr issue comment PROJ-482 --body-file -"],
  },
  'issue transition': {
    flags: ['tracker', 'dry-run'],
    usage: 'i2pr issue transition KEY|URL TO [--tracker ID] [--dry-run]',
    examples: ['i2pr issue transition PROJ-482 "In Progress"'],
  },
  'pr find': {
    flags: ['source', 'pr'],
    usage: 'i2pr pr find [--source BRANCH | --pr NUMBER|URL] [--format text|json]',
    examples: ['i2pr pr find', 'i2pr pr find --source fix/PROJ-482-actions', 'i2pr pr find --pr 42'],
  },
  'pr create': {
    flags: ['title', 'source', 'target', 'body', 'body-file', 'draft', 'dry-run'],
    usage: 'i2pr pr create --title T --source BRANCH [--target B] [--body TEXT | --body-file PATH|-] [--no-draft] [--dry-run]',
    examples: ['i2pr pr create --title "fix(web): PROJ-482 actions" --source fix/PROJ-482-actions --body-file -'],
  },
  'pr feedback': {
    flags: ['source', 'pr', 'since', 'include-resolved', 'include-self'],
    usage: 'i2pr pr feedback [--source BRANCH | --pr NUMBER|URL] [--since ISO8601] [--include-resolved] [--include-self]',
    examples: ['i2pr pr feedback --since "$(git log -1 --format=%cI)"', 'i2pr pr feedback --pr https://github.com/org/repo/pull/42'],
  },
  'pr checks': {
    flags: ['source', 'pr'],
    usage: 'i2pr pr checks [--source BRANCH | --pr NUMBER|URL] [--format text|json]',
    examples: ['i2pr pr checks', 'i2pr pr checks --pr 42 --format json'],
  },
  'convention branch': {
    flags: ['key', 'type', 'summary'],
    usage: 'i2pr convention branch --key KEY --type TYPE --summary TEXT',
    examples: ['i2pr convention branch --key PROJ-482 --type Bug --summary "Message actions unreachable"'],
  },
  'convention commit': {
    flags: ['key', 'type', 'subject', 'scope', 'module'],
    usage: 'i2pr convention commit --key KEY --type TYPE --subject TEXT [--scope S] [--module M]',
    examples: ['i2pr convention commit --key PROJ-482 --type Bug --scope client --subject "keep actions visible"'],
  },
  'convention pr-body': {
    flags: [],
    usage: 'i2pr convention pr-body [--format text|json]',
    examples: ['i2pr convention pr-body'],
  },
  'convention check-comment': {
    flags: ['body', 'body-file'],
    usage: 'i2pr convention check-comment (--body TEXT | --body-file PATH|-)',
    examples: ["printf 'Fixed: overlap.\\nPR: https://.../pull/12\\n' | i2pr convention check-comment --body-file -"],
  },
  'convention test-url': {
    flags: ['key'],
    usage: 'i2pr convention test-url --key KEY',
    examples: ['i2pr convention test-url --key PROJ-482'],
  },
};

function renderSubcommandHelp(name, spec) {
  return [
    `USAGE\n  ${spec.usage}`,
    '',
    'EXAMPLES',
    ...spec.examples.map((example) => `  ${example}`),
    '',
    'GLOBAL OPTIONS',
    '  --format text|json   --set path=value   --cwd PATH   -h, --help',
    '',
  ].join('\n');
}

function readBody(flags) {
  if (flags['body-file'] === '-') return readFileSync(0, 'utf8');
  if (typeof flags['body-file'] === 'string') return readFileSync(flags['body-file'], 'utf8');
  if (typeof flags.body === 'string') return flags.body;
  return null;
}

function emit(payload, flags, renderText) {
  if (flags.format === 'json') {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderText(payload)}\n`);
}

function warn(warnings = []) {
  for (const warning of warnings) process.stderr.write(`WARNING: ${warning}\n`);
}

const commands = {
  /**
   * Writes or updates a tracker entry in the user-level config. Existing
   * trackers and settings are preserved so multiple sites can coexist.
   */
  'config init'({ flags }) {
    const file = globalConfigPath(process.env);
    const type = flags.type ?? 'jira';
    if (!flags.site && type !== 'github-issues') {
      throw new IssueToPrError(
        ErrorCode.INVALID_INPUT,
        `--site is required for tracker type "${type}"\n  usage: ${COMMAND_SPECS['config init'].usage}`,
      );
    }

    const id = String(flags.id ?? 'default');
    const tracker = {
      id,
      type,
      ...(typeof flags.site === 'string' ? { site: flags.site } : {}),
      ...(typeof flags.deployment === 'string' ? { deployment: flags.deployment } : {}),
      ...(typeof flags.email === 'string' ? { email: flags.email } : {}),
      ...(typeof flags['token-env'] === 'string' ? { tokenEnv: flags['token-env'] } : {}),
      ...(typeof flags.host === 'string' ? { host: flags.host } : {}),
      ...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}),
      ...(typeof flags.projects === 'string'
        ? { projects: String(flags.projects).split(',').map((entry) => entry.trim()).filter(Boolean) }
        : {}),
    };

    let current = { trackers: [], defaultTracker: null };
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          current = { trackers: [], defaultTracker: null, ...parsed };
        }
      } catch (error) {
        if (!flags.force) {
          throw new IssueToPrError(ErrorCode.CONFIG_INVALID, `${file} is not valid JSON (${error.message}). Pass --force to replace it.`, { file });
        }
      }
    }

    const existingList = Array.isArray(current.trackers) ? [...current.trackers] : [];
    const existingIndex = existingList.findIndex((item) => item?.id === id);
    if (existingIndex !== -1 && !flags.force) {
      throw new IssueToPrError(
        ErrorCode.CONFIG_INVALID,
        `tracker "${id}" already exists in ${file}. Pass --force to update it, or choose another --id.`,
        { file, id },
      );
    }
    if (existingIndex !== -1) existingList[existingIndex] = tracker;
    else existingList.push(tracker);

    const nextConfig = {
      ...current,
      trackers: existingList,
      defaultTracker: flags.default || !current.defaultTracker ? id : current.defaultTracker,
    };

    if (flags['dry-run']) {
      emit({ file, tracker, config: nextConfig, dryRun: true }, flags, () => `[dry-run] Would write tracker "${id}" to ${file}`);
      return;
    }

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(nextConfig, null, 2)}\n`, { mode: 0o600 });

    emit({ file, tracker, updated: existingIndex !== -1 }, flags, (payload) =>
      `${payload.updated ? 'Updated' : 'Wrote'} tracker "${id}" in ${payload.file}`,
    );
  },

  'config show'({ resolved, flags }) {
    warn(resolved.warnings);
    emit({ sources: resolved.sources, repoRoot: resolved.repoRoot, values: explain(resolved) }, flags, (payload) =>
      [
        ...Object.entries(payload.sources).map(([layer, file]) => `${layer.padEnd(10)} ${file}`),
        '',
        ...payload.values.map((row) => {
          const value = typeof row.value === 'object' && row.value !== null ? JSON.stringify(row.value) : String(row.value);
          return `${row.path.padEnd(38)} ${value.padEnd(24)} ${row.source}`;
        }),
      ].join('\n'),
    );
  },

  'repo detect'({ resolved, flags, cwd }) {
    const { repo, targetBranch, targetBranchVia } = openHost({ cwd, config: resolved.config });
    emit({ ...repo, targetBranch, targetBranchVia }, flags, (payload) =>
      [
        `Provider:      ${payload.provider} (${payload.providerVia})`,
        `Host:          ${payload.host}`,
        `Repository:    ${payload.slug}`,
        `Remote:        ${payload.remoteName} → ${payload.remoteUrl}`,
        `TargetBranch:  ${payload.targetBranch ?? '(unresolved — set repo.targetBranch)'} (${payload.targetBranchVia})`,
      ].join('\n'),
    );
  },

  'toolchain detect'({ resolved, flags, cwd }) {
    const detected = detectToolchain({ cwd, commands: resolved.config.commands });
    emit(detected, flags, (payload) =>
      [
        `Ecosystem: ${payload.ecosystem ?? 'unknown'}${payload.ecosystems.length > 1 ? ` (+ ${payload.ecosystems.slice(1).join(', ')})` : ''}`,
        `Test:      ${payload.test.command ?? '(none)'}${payload.test.source ? `   [${payload.test.source}]` : ''}`,
        `Typecheck: ${payload.typecheck.command ?? '(none)'}${payload.typecheck.source ? `   [${payload.typecheck.source}]` : ''}`,
        `Lint:      ${payload.lint.command ?? '(none)'}${payload.lint.source ? `   [${payload.lint.source}]` : ''}`,
        `Format:    ${payload.format.command ?? '(none)'}${payload.format.source ? `   [${payload.format.source}]` : ''}`,
        ...payload.others.map(
          (other) =>
            `Also:      ${other.ecosystem} [${other.via}] — only for changes in that code: test ${other.test ?? '(none)'}, lint ${other.lint ?? '(none)'}, format ${other.format ?? '(none)'}`,
        ),
      ].join('\n'),
    );
  },

  branches({ flags, cwd }) {
    const key = typeof flags.key === 'string' ? flags.key : null;
    if (!key) throw new IssueToPrError(ErrorCode.INVALID_INPUT, `--key KEY is required\n  usage: ${COMMAND_SPECS.branches.usage}`);
    const branches = findIssueBranches({ cwd, issueKey: key });
    const worktrees = findIssueWorktrees({ cwd, issueKey: key });
    emit({ key, branches, worktrees, current: currentBranch({ cwd }) }, flags, (payload) => {
      if (payload.branches.length === 0 && payload.worktrees.length === 0) {
        return `No branch mentions ${payload.key}.`;
      }
      const lines = [...payload.branches];
      for (const wt of payload.worktrees) {
        lines.push(`worktree: ${wt.path}${wt.branch ? ` [${wt.branch}]` : ''}`);
      }
      return lines.join('\n');
    });
  },

  async 'issue list'({ resolved, flags, cwd }) {
    const { client } = openTracker({ config: resolved.config, trackerId: flags.tracker, cwd });
    const issues = await client.listIssues({ query: flags.query, limit: Number(flags.limit ?? 20) });
    emit({ issues }, flags, (payload) =>
      payload.issues.length === 0
        ? 'No issues matched.'
        : payload.issues
            .map(
              (issue) =>
                `${issue.key}  [${issue.type}]  ${issue.priority ?? '-'}  ${issue.status ?? '-'}\n    ${issue.title}`,
            )
            .join('\n'),
    );
  },

  async 'issue get'({ resolved, flags, positional, cwd }) {
    const key = positional[0];
    if (!key) throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['issue get'].usage}`);

    if (flags.download === true) {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['issue get'].usage}`);
    }

    const { client } = openTracker({ config: resolved.config, issueKey: key, trackerId: flags.tracker, cwd });
    const issue = await client.getIssue(key, { comments: flags.comments !== false });
    const intel = summarizeIntel(issue);

    if (flags.download && issue.attachments.length > 0) {
      if (client.downloadAttachment) {
        issue.downloaded = [];
        for (const attachment of issue.attachments) {
          issue.downloaded.push(await client.downloadAttachment(attachment, flags.download));
        }
      } else {
        warn([`${client.type} attachments cannot be downloaded here; nothing was saved to ${flags.download}.`]);
      }
    }

    emit({ issue, intel }, flags, (payload) => {
      const { issue: item } = payload;
      const lines = [
        `${item.key}  [${item.type}]  ${item.priority ?? '-'}  ${item.status ?? '-'}`,
        item.title,
        `Assignee: ${item.assignee ?? 'unassigned'}    ${item.url}`,
      ];
      if (item.components.length > 0) lines.push(`Components: ${item.components.join(', ')}`);
      if (item.labels.length > 0) lines.push(`Labels: ${item.labels.join(', ')}`);
      if (item.links.length > 0) lines.push(`Linked: ${item.links.map((link) => link.key).join(', ')}`);
      lines.push('', item.body || '(no description)');
      if (item.environment) lines.push('', 'Environment:', item.environment);
      for (const field of item.customFields ?? []) {
        lines.push('', `${field.name}:`, field.text);
      }

      if (item.attachmentAnchors.length > 0) {
        lines.push('', 'Images:');
        for (const anchor of item.attachmentAnchors) {
          lines.push(`  ${anchor.filename}  [${anchor.location}]  after: "${anchor.precedingText}"`);
        }
      }
      if (item.downloaded) {
        lines.push('', 'Downloaded:', ...item.downloaded.map((file) => `  ${file.path}`));
      }
      if (item.comments.length > 0) {
        lines.push('', `Comments (${item.comments.length}):`);
        for (const comment of item.comments) {
          lines.push(`  [${comment.createdAt}] ${comment.author}`);
          lines.push(...comment.body.split('\n').map((line) => `    ${line}`));
        }
      }
      return lines.join('\n');
    });
  },

  async 'issue comment'({ resolved, flags, positional, cwd }) {
    const key = positional[0];
    const body = readBody(flags);
    if (!key || !body) {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['issue comment'].usage}`);
    }

    const check = checkComment(body, resolved.config.conventions);
    warn(check.violations.map((violation) => `comment style: ${violation}`));

    if (flags['dry-run']) {
      emit({ key, body, check, dryRun: true }, flags, () => `[dry-run] Would comment on ${key} (${check.lines} lines, ${check.chars} chars)`);
      return;
    }

    const { client } = openTracker({ config: resolved.config, issueKey: key, trackerId: flags.tracker, cwd });
    const posted = await client.addComment(key, body);
    emit({ key, ...posted, check }, flags, (payload) => `Commented on ${payload.key} — ${payload.url}`);
  },

  async 'issue transition'({ resolved, flags, positional, cwd }) {
    const [key, target] = positional;
    if (!key || !target) {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['issue transition'].usage}`);
    }
    if (resolved.config.tracker.transitions === 'off') {
      throw new IssueToPrError(
        ErrorCode.NOT_SUPPORTED,
        'issue transitions are disabled. Set tracker.transitions in your config to enable them.',
      );
    }
    if (flags['dry-run']) {
      emit({ key, to: target, dryRun: true }, flags, () => `[dry-run] Would transition ${key} → ${target}`);
      return;
    }
    const { client } = openTracker({ config: resolved.config, issueKey: key, trackerId: flags.tracker, cwd });
    const result = await client.transitionIssue(key, target);
    emit(result, flags, (payload) => `${payload.key} → ${payload.to} (${payload.transition})`);
  },

  'pr find'({ resolved, flags, cwd }) {
    const { pullRequest } = resolveReview({
      cwd,
      config: resolved.config,
      url: typeof flags.pr === 'string' && flags.pr.startsWith('http') ? flags.pr : undefined,
      number: typeof flags.pr === 'string' && !flags.pr.startsWith('http') ? Number(flags.pr) : undefined,
      sourceBranch: typeof flags.source === 'string' ? flags.source : undefined,
    });

    emit({ pullRequest }, flags, (payload) =>
      payload.pullRequest
        ? [
            `#${payload.pullRequest.number}  ${payload.pullRequest.title}`,
            payload.pullRequest.url,
            `${payload.pullRequest.source} → ${payload.pullRequest.target}   draft=${payload.pullRequest.draft}  ${payload.pullRequest.state}`,
          ].join('\n')
        : 'No open pull request.',
    );
  },

  'pr create'({ resolved, flags, cwd }) {
    const { host, targetBranch } = openHost({ cwd, config: resolved.config });
    const target = typeof flags.target === 'string' ? flags.target : targetBranch;
    if (!target) {
      throw new IssueToPrError(
        ErrorCode.CONFIG_MISSING,
        'no target branch. The remote advertises none, so pass --target or set repo.targetBranch.',
      );
    }

    const draft = flags.draft !== false && resolved.config.conventions.pr.draft !== false;
    const forkTarget = resolved.config.conventions.pr.forkTarget ?? 'upstream';
    const body = readBody(flags) ?? '';

    if (flags['dry-run']) {
      if (!flags.title || typeof flags.title !== 'string') {
        throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'a pull request title is required');
      }
      if (!flags.source || typeof flags.source !== 'string') {
        throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'a source branch is required');
      }
      emit(
        { title: flags.title, source: flags.source, target, draft, forkTarget, dryRun: true },
        flags,
        (payload) => `[dry-run] Would create PR "${payload.title}" (${payload.source} → ${payload.target}, draft=${payload.draft})`,
      );
      return;
    }

    const created = host.createPullRequest({
      title: typeof flags.title === 'string' ? flags.title : '',
      body,
      source: typeof flags.source === 'string' ? flags.source : '',
      target,
      draft,
      forkTarget,
    });

    if (created.alreadyExisted) {
      process.stderr.write('NOTE: an open pull request already existed for this branch; returning it.\n');
    }
    emit(created, flags, (payload) =>
      [
        `${payload.alreadyExisted ? 'Existing' : 'Created'} #${payload.number} in ${payload.targetRepo}`,
        payload.url,
        `${payload.source} → ${payload.target}   draft=${payload.draft}`,
      ].join('\n'),
    );
  },

  async 'pr feedback'({ resolved, flags, cwd }) {
    const isUrl = typeof flags.pr === 'string' && flags.pr.startsWith('http');
    const { host, pullRequest, sourceBranch } = resolveReview({
      cwd,
      config: resolved.config,
      url: isUrl ? flags.pr : undefined,
      number: !isUrl && typeof flags.pr === 'string' ? Number(flags.pr) : undefined,
      sourceBranch: typeof flags.source === 'string' ? flags.source : undefined,
    });

    if (!pullRequest) {
      throw new IssueToPrError(
        ErrorCode.PR_NOT_FOUND,
        `no open pull request for ${flags.source ?? sourceBranch ?? 'the current branch'}. Reviewer feedback may still be on the issue — read the issue comments instead.`,
        { branch: flags.source ?? sourceBranch ?? null },
      );
    }

    const excludeAuthors = flags['include-self'] ? [] : [host.viewer()].filter(Boolean);
    const { feedback, warnings } = host.listFeedback(pullRequest, {
      since: typeof flags.since === 'string' ? flags.since : null,
      includeResolved: Boolean(flags['include-resolved']),
      excludeAuthors,
    });
    warn(warnings);

    emit({ pullRequest, feedback, excludedAuthors: excludeAuthors }, flags, (payload) =>
      [
        `PR #${payload.pullRequest.number}  ${payload.pullRequest.url}`,
        `Feedback items: ${payload.feedback.length}`,
        '',
        ...payload.feedback.flatMap((item) => [
          `[${item.kind}${item.state ? ` ${item.state}` : ''}${item.path ? ` ${item.path}${item.line ? `:${item.line}` : ''}` : ''}${item.resolved === null ? ' resolved=unknown' : ''}] ${item.author}  ${item.createdAt}`,
          ...item.body.split('\n').map((line) => `  ${line}`),
          '',
        ]),
      ].join('\n'),
    );
  },

  'pr checks'({ resolved, flags, cwd }) {
    const isUrl = typeof flags.pr === 'string' && flags.pr.startsWith('http');
    const { host, pullRequest, sourceBranch } = resolveReview({
      cwd,
      config: resolved.config,
      url: isUrl ? flags.pr : undefined,
      number: !isUrl && typeof flags.pr === 'string' ? Number(flags.pr) : undefined,
      sourceBranch: typeof flags.source === 'string' ? flags.source : undefined,
    });

    if (!pullRequest) {
      throw new IssueToPrError(
        ErrorCode.PR_NOT_FOUND,
        `no open pull request for ${flags.source ?? sourceBranch ?? 'the current branch'}.`,
        { branch: flags.source ?? sourceBranch ?? null },
      );
    }

    const status = host.listChecks(pullRequest);
    emit({ pullRequest, ...status }, flags, (payload) =>
      [
        `PR #${payload.pullRequest.number}  overall=${payload.overall}  (${payload.checks.length} checks)  review=${payload.review?.decision ?? 'unknown'}  merge=${payload.review?.mergeState ?? 'unknown'}`,
        ...payload.checks.map(
          (check) => `  [${check.bucket || check.state}] ${check.name}${check.url ? ` — ${check.url}` : ''}`,
        ),
      ].join('\n'),
    );
  },

  'convention branch'({ resolved, flags }) {
    const issue = {
      key: typeof flags.key === 'string' ? flags.key : '',
      type: typeof flags.type === 'string' ? flags.type : 'Task',
      title: typeof flags.summary === 'string' ? flags.summary : '',
    };
    const branch = branchName({ issue, conventions: resolved.config.conventions });
    emit({ branch }, flags, (payload) => payload.branch);
  },

  'convention commit'({ resolved, flags }) {
    const issue = {
      key: typeof flags.key === 'string' ? flags.key : '',
      type: typeof flags.type === 'string' ? flags.type : 'Task',
      title: typeof flags.subject === 'string' ? flags.subject : '',
    };
    const message = commitMessage({
      issue,
      conventions: resolved.config.conventions,
      scope: typeof flags.scope === 'string' ? flags.scope : null,
      module: typeof flags.module === 'string' ? flags.module : null,
      subject: typeof flags.subject === 'string' ? flags.subject : undefined,
    });
    const title = pullRequestTitle({
      issue,
      conventions: resolved.config.conventions,
      scope: typeof flags.scope === 'string' ? flags.scope : null,
      module: typeof flags.module === 'string' ? flags.module : null,
      subject: typeof flags.subject === 'string' ? flags.subject : undefined,
    });
    emit({ commit: message, prTitle: title }, flags, (payload) =>
      `commit:   ${payload.commit}\npr title: ${payload.prTitle}`,
    );
  },

  'convention pr-body'({ resolved, flags }) {
    const source = resolvePrBodySource({
      conventions: resolved.config.conventions,
      repoRoot: resolved.repoRoot,
      fs: { read: (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } } },
    });
    emit(source, flags, (payload) => `# source: ${payload.mode}${payload.path ? ` (${payload.path})` : ''}\n${payload.template}`);
  },

  'convention check-comment'({ resolved, flags }) {
    const body = readBody(flags);
    if (body === null) throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['convention check-comment'].usage}`);
    const check = checkComment(body, resolved.config.conventions);
    emit(check, flags, (payload) =>
      payload.ok
        ? `OK — ${payload.lines} lines, ${payload.chars} characters.`
        : `Not within the comment style:\n${payload.violations.map((violation) => `  - ${violation}`).join('\n')}`,
    );
  },

  'convention test-url'({ resolved, flags }) {
    if (!flags.key || typeof flags.key !== 'string') {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, `usage: ${COMMAND_SPECS['convention test-url'].usage}`);
    }
    const url = testUrl(resolved.config.testUrlPattern, flags.key);
    emit({ url }, flags, (payload) => payload.url ?? '(testUrlPattern is not set)');
  },
};

async function main(argv) {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }

  const { positional, flags, overrides } = parseArgs(argv);
  const twoWord = positional.slice(0, 2).join(' ');
  const commandName = commands[twoWord] ? twoWord : commands[positional[0]] ? positional[0] : null;

  if (flags.help) {
    if (commandName && COMMAND_SPECS[commandName]) {
      process.stdout.write(renderSubcommandHelp(commandName, COMMAND_SPECS[commandName]));
    } else {
      process.stdout.write(USAGE);
    }
    return 0;
  }

  if (!commandName) {
    process.stderr.write(`ERROR: INVALID_INPUT: unknown command "${positional.join(' ')}"\n\n${USAGE}`);
    return 1;
  }

  const spec = COMMAND_SPECS[commandName];
  validateFlags(flags, spec?.flags ?? [], spec?.usage ?? '');

  const cwd = typeof flags.cwd === 'string' ? flags.cwd : process.cwd();
  const rest = commandName.includes(' ') ? positional.slice(2) : positional.slice(1);

  const resolved = resolveConfig({ cwd, flags: overrides });
  await commands[commandName]({ resolved, flags, positional: rest, cwd });
  return 0;
}

let wantsJson = false;
try {
  wantsJson = parseArgs(process.argv.slice(2)).flags.format === 'json';
} catch {
  wantsJson = process.argv.some((arg, i, arr) => arg === '--format=json' || (arg === '--format' && arr[i + 1] === 'json'));
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const typed =
    error instanceof IssueToPrError
      ? error
      : new IssueToPrError('UNEXPECTED', redact(error?.message ?? String(error)));
  process.stderr.write(
    wantsJson ? `${JSON.stringify(typed.toJSON())}\n` : `ERROR: ${typed.code}: ${typed.message}\n`,
  );
  process.exitCode = 1;
}
