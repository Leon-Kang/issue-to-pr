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
import { resolveConfig, explain, globalConfigPath } from '../lib/config/index.js';
import { openHost, resolveReview, currentBranch, findIssueBranches } from '../lib/git-host/index.js';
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
  i2pr config init --id NAME --type jira --site URL [--email E] [--token-env VAR] [--projects A,B]
  i2pr config show                 [--format text|json]
  i2pr repo detect                 [--format text|json]
  i2pr toolchain detect            [--format text|json]
  i2pr branches --key KEY          [--format text|json]

  i2pr issue list                  [--query Q] [--limit N] [--tracker ID]
  i2pr issue get KEY               [--no-comments] [--download DIR]
  i2pr issue comment KEY           --body TEXT | --body-file PATH|-
  i2pr issue transition KEY TO

  i2pr pr find                     [--source BRANCH | --pr NUMBER|URL]
  i2pr pr create --title T --source BRANCH [--target B] [--body-file PATH|-] [--no-draft]
  i2pr pr feedback                 [--source BRANCH | --pr NUMBER|URL] [--since ISO8601]
                                   [--include-resolved] [--include-self]

  i2pr convention branch --key KEY --type TYPE --summary TEXT
  i2pr convention commit --key KEY --type TYPE --subject TEXT [--scope S] [--module M]
  i2pr convention pr-body
  i2pr convention check-comment    --body-file -
  i2pr convention test-url --key KEY

OPTIONS
  --format text|json    Output format (default: text)
  --set path=value      Override any config value, e.g. --set repo.targetBranch=main
  --cwd PATH            Run as if in this directory
  -h, --help            Show this help

EXAMPLES
  i2pr repo detect --format json
  i2pr issue list --limit 10
  i2pr issue get PROJ-482 --download /tmp/shots
  i2pr pr feedback --since "$(git log -1 --format=%cI)"
  i2pr pr create --title "fix(web): PROJ-482 keep actions visible" \\
                 --source fix/PROJ-482-actions --body-file -
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const overrides = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (name === 'set') {
      const [path, ...rest] = String(argv[++index] ?? '').split('=');
      overrides[path] = rest.join('=');
      continue;
    }
    if (name.startsWith('no-')) {
      flags[name.slice(3)] = false;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[name] = true;
    } else {
      flags[name] = next;
      index += 1;
    }
  }

  return { positional, flags, overrides };
}

function readBody(flags) {
  if (flags['body-file'] === '-') return readFileSync(0, 'utf8');
  if (flags['body-file']) return readFileSync(flags['body-file'], 'utf8');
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
   * Writes a user-level config skeleton. Non-interactive by design: every value
   * comes from a flag, so an agent can run it without a prompt.
   */
  'config init'({ flags }) {
    const file = globalConfigPath(process.env);
    if (existsSync(file) && !flags.force) {
      throw new IssueToPrError(ErrorCode.CONFIG_INVALID, `${file} already exists. Pass --force to overwrite.`, {
        file,
      });
    }
    if (!flags.site && flags.type !== 'github-issues') {
      throw new IssueToPrError(
        ErrorCode.INVALID_INPUT,
        'usage: i2pr config init --id NAME --type jira --site https://acme.atlassian.net --email you@acme.test --token-env ACME_TOKEN [--projects PROJ,DFT]',
      );
    }

    const id = flags.id ?? 'default';
    const tracker = {
      id,
      type: flags.type ?? 'jira',
      ...(flags.site ? { site: flags.site } : {}),
      ...(flags.deployment ? { deployment: flags.deployment } : {}),
      ...(flags.email ? { email: flags.email } : {}),
      ...(flags['token-env'] ? { tokenEnv: flags['token-env'] } : {}),
      ...(flags.projects ? { projects: String(flags.projects).split(',').map((entry) => entry.trim()) } : {}),
    };

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ trackers: [tracker], defaultTracker: id }, null, 2)}\n`, { mode: 0o600 });

    emit({ file, tracker }, flags, (payload) => `Wrote ${payload.file}`);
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
    const key = flags.key;
    if (!key) throw new IssueToPrError(ErrorCode.INVALID_INPUT, '--key KEY is required');
    const branches = findIssueBranches({ cwd, issueKey: key });
    emit({ key, branches, current: currentBranch({ cwd }) }, flags, (payload) =>
      payload.branches.length === 0
        ? `No branch mentions ${payload.key}.`
        : payload.branches.join('\n'),
    );
  },

  async 'issue list'({ resolved, flags, cwd }) {
    const { client } = openTracker({ config: resolved.config, trackerId: flags.tracker, cwd });
    const issues = await client.listIssues({ query: flags.query, limit: Number(flags.limit ?? 20) });
    emit({ issues }, flags, (payload) =>
      payload.issues.length === 0
        ? 'No issues matched.'
        : payload.issues
            .map((issue) =>
              `${issue.key}  [${issue.type}]  ${issue.priority ?? '-'}  ${issue.status ?? '-'}\n    ${issue.title}`,
            )
            .join('\n'),
    );
  },

  async 'issue get'({ resolved, flags, positional, cwd }) {
    const key = positional[0];
    if (!key) throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'usage: i2pr issue get KEY');

    if (flags.download === true) {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'usage: i2pr issue get KEY --download DIR');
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
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'usage: i2pr issue comment KEY --body-file -');
    }

    const check = checkComment(body, resolved.config.conventions);
    warn(check.violations.map((violation) => `comment style: ${violation}`));

    const { client } = openTracker({ config: resolved.config, issueKey: key, trackerId: flags.tracker, cwd });
    const posted = await client.addComment(key, body);
    emit({ key, ...posted, check }, flags, (payload) => `Commented on ${payload.key} — ${payload.url}`);
  },

  async 'issue transition'({ resolved, flags, positional, cwd }) {
    const [key, target] = positional;
    if (!key || !target) {
      throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'usage: i2pr issue transition KEY "In Progress"');
    }
    if (resolved.config.tracker.transitions === 'off') {
      throw new IssueToPrError(
        ErrorCode.NOT_SUPPORTED,
        'issue transitions are disabled. Set tracker.transitions in your config to enable them.',
      );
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
      sourceBranch: flags.source,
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
    const target = flags.target ?? targetBranch;
    if (!target) {
      throw new IssueToPrError(
        ErrorCode.CONFIG_MISSING,
        'no target branch. The remote advertises none, so pass --target or set repo.targetBranch.',
      );
    }

    const created = host.createPullRequest({
      title: flags.title,
      body: readBody(flags) ?? '',
      source: flags.source,
      target,
      draft: flags.draft !== false && resolved.config.conventions.pr.draft !== false,
      forkTarget: resolved.config.conventions.pr.forkTarget ?? 'upstream',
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
      sourceBranch: flags.source,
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
      since: flags.since,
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

  'convention branch'({ resolved, flags }) {
    const issue = { key: flags.key, type: flags.type ?? 'Task', title: flags.summary ?? '' };
    const branch = branchName({ issue, conventions: resolved.config.conventions });
    emit({ branch }, flags, (payload) => payload.branch);
  },

  'convention commit'({ resolved, flags }) {
    const issue = { key: flags.key, type: flags.type ?? 'Task', title: flags.subject ?? '' };
    const message = commitMessage({
      issue,
      conventions: resolved.config.conventions,
      scope: flags.scope ?? null,
      module: flags.module ?? null,
      subject: flags.subject,
    });
    const title = pullRequestTitle({
      issue,
      conventions: resolved.config.conventions,
      scope: flags.scope ?? null,
      module: flags.module ?? null,
      subject: flags.subject,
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
    if (body === null) throw new IssueToPrError(ErrorCode.INVALID_INPUT, 'pass --body or --body-file -');
    const check = checkComment(body, resolved.config.conventions);
    emit(check, flags, (payload) =>
      payload.ok
        ? `OK — ${payload.lines} lines, ${payload.chars} characters.`
        : `Not within the comment style:\n${payload.violations.map((violation) => `  - ${violation}`).join('\n')}`,
    );
  },

  'convention test-url'({ resolved, flags }) {
    const url = testUrl(resolved.config.testUrlPattern, flags.key);
    emit({ url }, flags, (payload) => payload.url ?? '(testUrlPattern is not set)');
  },
};

async function main(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }

  const { positional, flags, overrides } = parseArgs(argv);
  const cwd = flags.cwd ?? process.cwd();

  const twoWord = positional.slice(0, 2).join(' ');
  const handler = commands[twoWord] ?? commands[positional[0]];
  if (!handler) {
    process.stderr.write(`ERROR: INVALID_INPUT: unknown command "${positional.join(' ')}"\n\n${USAGE}`);
    return 1;
  }
  const rest = commands[twoWord] ? positional.slice(2) : positional.slice(1);

  const resolved = resolveConfig({ cwd, flags: overrides });
  await handler({ resolved, flags, positional: rest, cwd });
  return 0;
}

const wantsJson = parseArgs(process.argv.slice(2)).flags.format === 'json';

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
