import { ErrorCode, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { selectTracker } from '../config/index.js';
import { createJiraTracker } from './jira.js';
import { createGitHubIssuesTracker } from './github-issues.js';

export { adfToText, attachmentAnchors, textToAdf } from './adf.js';
export { DEFAULT_QUERY, ISSUE_FIELDS } from './jira.js';
export { parseIssueRef } from './github-issues.js';

const FACTORIES = {
  jira: createJiraTracker,
  'github-issues': createGitHubIssuesTracker,
};

/** Trackers named in DESIGN.md as contract-ready but not implemented yet. */
const PLANNED = new Set(['linear', 'azure-boards', 'youtrack']);

export function createTracker({ tracker, repo = null, run = defaultRun, cwd, fetch, env } = {}) {
  const type = tracker?.type;
  const factory = FACTORIES[type];

  if (!factory) {
    fail(
      PLANNED.has(type) ? ErrorCode.NOT_SUPPORTED : ErrorCode.CONFIG_INVALID,
      PLANNED.has(type)
        ? `tracker type "${type}" is not implemented yet`
        : `unknown tracker type "${type}". Supported: ${Object.keys(FACTORIES).join(', ')}.`,
      { type, supported: Object.keys(FACTORIES) },
    );
  }

  return factory({ tracker, repo, run, cwd, fetch, env });
}

/**
 * Resolves the tracker for an issue key from the effective config.
 *
 * Splitting selection from construction keeps the ambiguity error — two Jira
 * sites, no default — separate from any network or credential problem, so the
 * message tells the user which one they actually have.
 */
export function openTracker({ config, issueKey = null, trackerId = null, repo = null, run, cwd, fetch, env } = {}) {
  const tracker = selectTracker(config, { id: trackerId, issueKey });
  return { tracker, client: createTracker({ tracker, repo, run, cwd, fetch, env }) };
}

/**
 * Splits an issue body into the parts a recon pass needs to judge completeness.
 *
 * This is intentionally shallow — it reports what is present, never what it
 * means. Deciding whether a ticket is specified enough to start is the policy
 * layer's job, and it needs a human's judgement, not a regex's.
 */
export function summarizeIntel(issue) {
  const customFields = issue.customFields ?? [];
  const text = [
    issue.title,
    issue.body,
    issue.environment,
    ...customFields.map((field) => `${field.name}\n${field.text}`),
  ]
    .filter(Boolean)
    .join('\n');
  const hasSteps = /(steps to reproduce|repro steps|reproduction|steps:)/i.test(text);
  const hasExpected = /(expected|should\s+(be|show|not)|acceptance criteria|AC:)/i.test(text);
  const hasActual = /(actual|instead|currently|observed)/i.test(text);

  return {
    key: issue.key,
    type: issue.type,
    hasDescription: (issue.body ?? '').trim().length > 0,
    customFields: customFields.map((field) => field.name),
    hasSteps,
    hasExpected,
    hasActual,
    commentCount: issue.comments?.length ?? 0,
    linkCount: issue.links?.length ?? 0,
    attachments: (issue.attachments ?? []).map((attachment) => ({
      filename: attachment.filename,
      readable: attachment.readable === true,
    })),
    unreadableAttachments: (issue.attachments ?? []).filter((attachment) => attachment.readable !== true).length,
    anchors: issue.attachmentAnchors ?? [],
  };
}
