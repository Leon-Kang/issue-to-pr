import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ErrorCode, brief, fail } from '../errors.js';
import { run as defaultRun } from '../process.js';
import { toUtcIso, isAfter, byTimestamp } from '../time.js';
import { adfToText, attachmentAnchors, textToAdf } from './adf.js';

/**
 * Fields are always requested explicitly.
 *
 * The REST API omits `comment`, `attachment` and `issuelinks` from its default
 * field set. An issue that came back without them looks like an issue with no
 * discussion and no screenshots, which is the most consequential way to misread
 * a ticket.
 */
export const ISSUE_FIELDS = [
  'summary',
  'description',
  'environment',
  'status',
  'issuetype',
  'priority',
  'labels',
  'components',
  'assignee',
  'reporter',
  'issuelinks',
  'attachment',
  'comment',
  'parent',
  'subtasks',
  'duedate',
  'fixVersions',
  'created',
  'updated',
];

/**
 * `statusCategory != Done` instead of naming statuses.
 *
 * A query that lists `status not in (Done, Cancelled)` fails outright on a site
 * whose workflow uses different names, and a localized site has different names
 * by definition. Status categories are a fixed, translated-at-display-time set.
 *
 * `priority DESC` is highest-first per Atlassian's ORDER BY reference; `ASC`
 * would put the lowest priority at the top of the list.
 */
export const DEFAULT_QUERY =
  'assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, updated DESC';

const LIST_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'updated'];

/**
 * Custom field types that hold prose. Acceptance criteria, repro steps and
 * expected results usually live in fields like these rather than in the
 * description, and their IDs differ per site, so they are found by type.
 */
const TEXT_FIELD_TYPES = [
  'com.atlassian.jira.plugin.system.customfieldtypes:textarea',
  'com.atlassian.jira.plugin.system.customfieldtypes:textfield',
];

export function tokenizeCommand(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaping = false;
  const text = String(input ?? '').trim();

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (quote || escaping) {
    fail(ErrorCode.CONFIG_INVALID, 'credentialCommand has an unclosed quote or trailing escape');
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function normalizeIssueKey(input) {
  const text = String(input ?? '').trim();
  const browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/i.exec(text);
  return browse ? browse[1].toUpperCase() : text;
}

function resolveToken(tracker, { env = process.env, run = defaultRun } = {}) {
  if (tracker.tokenEnv) {
    const value = env[tracker.tokenEnv];
    if (!value) {
      fail(ErrorCode.CONFIG_MISSING, `${tracker.tokenEnv} is not set in the environment`, {
        tracker: tracker.id,
      });
    }
    return value;
  }

  if (tracker.credentialCommand) {
    // Deliberately shell-free: the command is configured by the user at user
    // level, and a repository config cannot introduce one.
    const [command, ...args] = tokenizeCommand(tracker.credentialCommand);
    if (!command) {
      fail(ErrorCode.CONFIG_INVALID, `credentialCommand for ${tracker.id} is empty`, { tracker: tracker.id });
    }
    const result = run(command, args);
    if (result.code !== 0) {
      fail(ErrorCode.CONFIG_INVALID, `credentialCommand for ${tracker.id} failed: ${brief(result.stderr)}`, {
        tracker: tracker.id,
      });
    }
    return result.stdout.trim();
  }

  const conventional = env[`I2PR_TOKEN_${String(tracker.id ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  if (conventional) return conventional;
  if (tracker.token) return tracker.token;

  fail(
    ErrorCode.CONFIG_MISSING,
    `no credential for tracker "${tracker.id}". Set "tokenEnv" or "credentialCommand" in your user config.`,
    { tracker: tracker.id },
  );
}

export function createJiraTracker({
  tracker,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  run = defaultRun,
} = {}) {
  const site = String(tracker.site ?? '').replace(/\/+$/, '');
  if (!site) fail(ErrorCode.CONFIG_MISSING, `tracker "${tracker.id}" has no "site"`);

  const isCloud = (tracker.deployment ?? 'cloud') === 'cloud';
  const api = `${site}/rest/api/${isCloud ? '3' : '2'}`;

  let cachedAuth = null;
  function authHeader() {
    if (cachedAuth) return cachedAuth;
    const token = resolveToken(tracker, { env, run });
    if (isCloud) {
      if (!tracker.email) {
        fail(ErrorCode.CONFIG_MISSING, `Jira Cloud needs "email" alongside the API token for ${tracker.id}`);
      }
      cachedAuth = `Basic ${Buffer.from(`${tracker.email}:${token}`).toString('base64')}`;
    } else {
      // Jira Server and Data Center use a personal access token as a bearer.
      cachedAuth = `Bearer ${token}`;
    }
    return cachedAuth;
  }

  async function request(pathname, { method = 'GET', body, raw = false } = {}) {
    const url = pathname.startsWith('http') ? pathname : `${api}${pathname}`;
    // Resolved before the try block: a missing credential is a config problem,
    // and reporting it as "could not reach the site" sends the user debugging
    // their network instead of their config.
    const authorization = authHeader();

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: authorization,
          Accept: raw ? '*/*' : 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      fail(ErrorCode.API_ERROR, `could not reach ${site}: ${brief(error.message)}`);
    }

    if (response.status === 401) {
      fail(ErrorCode.AUTH_REQUIRED, `${site} rejected the credential for tracker "${tracker.id}"`, {
        tracker: tracker.id,
      });
    }
    if (response.status === 404) {
      fail(ErrorCode.ISSUE_NOT_FOUND, `${site} has no such issue or endpoint (${pathname})`);
    }
    if (response.status === 429) {
      fail(ErrorCode.RATE_LIMITED, `${site} is rate limiting this token`, {
        retryAfter: response.headers?.get?.('retry-after') ?? null,
      });
    }
    if (!response.ok) {
      let detail = '';
      try {
        const payload = await response.json();
        detail = [
          ...(payload.errorMessages ?? []),
          ...Object.entries(payload.errors ?? {}).map(([key, value]) => `${key}: ${value}`),
        ].join('; ');
      } catch {
        detail = '';
      }
      fail(ErrorCode.API_ERROR, `${site} returned HTTP ${response.status}${detail ? ` — ${brief(detail)}` : ''}`, {
        status: response.status,
      });
    }

    if (raw) return response;
    return response.status === 204 ? null : response.json();
  }

  function issueUrl(key) {
    return `${site}/browse/${key}`;
  }

  function normalizeComment(raw) {
    return {
      id: String(raw.id),
      author: raw.author?.displayName ?? raw.author?.name ?? 'unknown',
      body: adfToText(raw.body),
      createdAt: toUtcIso(raw.created),
      updatedAt: toUtcIso(raw.updated),
      anchors: attachmentAnchors(raw.body),
    };
  }

  let cachedTextFields = null;
  /**
   * Best effort: a site that hides the field list still yields the standard
   * fields, and a credential problem resurfaces on the issue request itself.
   */
  async function textFields() {
    if (cachedTextFields) return cachedTextFields;
    try {
      const fields = await request('/field');
      cachedTextFields = (Array.isArray(fields) ? fields : [])
        .filter((field) => field.custom && TEXT_FIELD_TYPES.includes(field.schema?.custom))
        .map((field) => ({ id: field.id, name: field.name }));
    } catch {
      cachedTextFields = [];
    }
    return cachedTextFields;
  }

  return {
    type: 'jira',
    id: tracker.id,
    site,

    capabilities() {
      return {
        transitions: true,
        attachmentDownload: true,
        deployment: isCloud ? 'cloud' : 'server',
      };
    },

    async listIssues({ query, limit = 20 } = {}) {
      const jql = query ?? tracker.listQuery ?? DEFAULT_QUERY;
      const issues = [];

      if (isCloud) {
        let nextPageToken = null;
        do {
          const payload = await request('/search/jql', {
            method: 'POST',
            body: { jql, fields: LIST_FIELDS, maxResults: Math.min(limit - issues.length, 100), nextPageToken },
          });
          issues.push(...(payload.issues ?? []));
          nextPageToken = payload.nextPageToken ?? null;
        } while (nextPageToken && issues.length < limit);
      } else {
        let startAt = 0;
        for (;;) {
          const params = new URLSearchParams({
            jql,
            fields: LIST_FIELDS.join(','),
            startAt: String(startAt),
            maxResults: String(Math.min(limit - issues.length, 100)),
          });
          const payload = await request(`/search?${params}`);
          issues.push(...(payload.issues ?? []));
          startAt += payload.maxResults ?? 0;
          if (issues.length >= limit || startAt >= (payload.total ?? 0)) break;
        }
      }

      return issues.slice(0, limit).map((raw) => ({
        key: raw.key,
        title: raw.fields?.summary ?? '',
        type: raw.fields?.issuetype?.name ?? 'Task',
        priority: raw.fields?.priority?.name ?? null,
        status: raw.fields?.status?.name ?? null,
        statusCategory: raw.fields?.status?.statusCategory?.key ?? null,
        updatedAt: toUtcIso(raw.fields?.updated),
        url: issueUrl(raw.key),
      }));
    },

    async getIssue(rawKey, { comments = true } = {}) {
      const key = normalizeIssueKey(rawKey);
      const customText = await textFields();
      const fields = [
        ...(comments ? ISSUE_FIELDS : ISSUE_FIELDS.filter((field) => field !== 'comment')),
        ...customText.map((field) => field.id),
      ];
      const raw = await request(`/issue/${encodeURIComponent(key)}?fields=${fields.join(',')}`);
      const f = raw.fields ?? {};

      const customFields = customText
        .map((field) => ({ ...field, value: f[field.id] }))
        .filter((field) => adfToText(field.value).trim().length > 0)
        .map(({ id, name, value }) => ({ id, name, text: adfToText(value), anchors: attachmentAnchors(value) }));

      const attachments = (f.attachment ?? []).map((item) => ({
        id: String(item.id),
        filename: item.filename,
        mimeType: item.mimeType ?? null,
        size: item.size ?? null,
        /** True because this credential can fetch the bytes; see downloadAttachment. */
        readable: true,
        url: item.content ?? null,
      }));

      const bodyAnchors = attachmentAnchors(f.description);
      const embedded = f.comment?.comments ?? [];
      // The issue response embeds a capped page of comments; a longer thread
      // must be paged in full, or the newest discussion is silently missing.
      const commentList =
        comments && (f.comment?.total ?? 0) > embedded.length
          ? await this.listComments(key)
          : embedded.map(normalizeComment);

      return {
        ref: { tracker: tracker.id, key: raw.key, url: issueUrl(raw.key) },
        key: raw.key,
        title: f.summary ?? '',
        body: adfToText(f.description),
        environment: adfToText(f.environment),
        customFields: customFields.map(({ anchors, ...field }) => field),
        type: f.issuetype?.name ?? 'Task',
        priority: f.priority?.name ?? null,
        status: f.status?.name ?? null,
        statusCategory: f.status?.statusCategory?.key ?? null,
        assignee: f.assignee?.displayName ?? null,
        reporter: f.reporter?.displayName ?? null,
        labels: f.labels ?? [],
        components: (f.components ?? []).map((component) => component.name),
        parent: f.parent?.key ?? null,
        subtasks: (f.subtasks ?? []).map((task) => task.key),
        links: (f.issuelinks ?? [])
          .map((link) => link.outwardIssue ?? link.inwardIssue)
          .filter(Boolean)
          .map((issue) => ({ tracker: tracker.id, key: issue.key, url: issueUrl(issue.key) })),
        attachments,
        /** Where each image sits in the description, so it can be tied to a requirement. */
        attachmentAnchors: [
          ...bodyAnchors.map((anchor) => ({ ...anchor, location: 'description' })),
          ...customFields.flatMap((field) =>
            field.anchors.map((anchor) => ({ ...anchor, location: `field:${field.name}` })),
          ),
          ...commentList.flatMap((comment) =>
            comment.anchors.map((anchor) => ({ ...anchor, location: `comment:${comment.id}` })),
          ),
        ],
        comments: commentList,
        createdAt: toUtcIso(f.created),
        updatedAt: toUtcIso(f.updated),
        url: issueUrl(raw.key),
      };
    },

    async listComments(rawKey, { since = null } = {}) {
      const key = normalizeIssueKey(rawKey);
      const all = [];
      let startAt = 0;
      for (;;) {
        const payload = await request(
          `/issue/${encodeURIComponent(key)}/comment?orderBy=created&startAt=${startAt}&maxResults=100`,
        );
        all.push(...(payload.comments ?? []));
        startAt += payload.maxResults ?? 0;
        if (startAt >= (payload.total ?? 0) || (payload.comments ?? []).length === 0) break;
      }

      return all
        .map(normalizeComment)
        .filter((comment) => isAfter(comment.createdAt, since))
        .sort(byTimestamp('createdAt'));
    },

    async addComment(rawKey, body) {
      const key = normalizeIssueKey(rawKey);
      const text = String(body ?? '').trim();
      if (!text) fail(ErrorCode.INVALID_INPUT, 'the comment body is empty');

      const payload = await request(`/issue/${encodeURIComponent(key)}/comment`, {
        method: 'POST',
        body: { body: isCloud ? textToAdf(text) : text },
      });
      return {
        id: String(payload.id),
        url: `${issueUrl(key)}?focusedCommentId=${payload.id}`,
      };
    },

    /** Downloads an attachment so the agent can actually look at a screenshot. */
    async downloadAttachment(attachment, directory) {
      if (!attachment?.url) fail(ErrorCode.INVALID_INPUT, 'the attachment has no content URL');
      const response = await request(attachment.url, { raw: true });
      const bytes = Buffer.from(await response.arrayBuffer());
      const safeName = path.basename(attachment.filename).replace(/[^\w.\- ]+/g, '_');
      mkdirSync(directory, { recursive: true });
      const target = path.join(directory, safeName);
      writeFileSync(target, bytes);
      return { path: target, bytes: bytes.length };
    },

    async listTransitions(rawKey) {
      const key = normalizeIssueKey(rawKey);
      const payload = await request(`/issue/${encodeURIComponent(key)}/transitions`);
      return (payload?.transitions ?? []).map((transition) => ({
        id: transition.id,
        name: transition.name,
        to: transition.to?.name ?? null,
      }));
    },

    /** Only reachable when the caller has already checked config; see tracker.transitions. */
    async transitionIssue(rawKey, target) {
      const key = normalizeIssueKey(rawKey);
      const transitions = await this.listTransitions(key);
      const wanted = String(target).toLowerCase();
      const match = transitions.find(
        (transition) =>
          transition.name.toLowerCase() === wanted || String(transition.to).toLowerCase() === wanted,
      );
      if (!match) {
        fail(ErrorCode.INVALID_INPUT, `"${target}" is not an available transition for ${key}`, {
          available: transitions.map((transition) => transition.name),
        });
      }
      await request(`/issue/${encodeURIComponent(key)}/transitions`, {
        method: 'POST',
        body: { transition: { id: match.id } },
      });
      return { key, transition: match.name, to: match.to };
    },
  };
}
