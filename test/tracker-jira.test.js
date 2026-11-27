import test from 'node:test';
import assert from 'node:assert/strict';

import { createJiraTracker, DEFAULT_QUERY } from '../lib/tracker/jira.js';
import { adfToText, attachmentAnchors, textToAdf } from '../lib/tracker/adf.js';
import { summarizeIntel } from '../lib/tracker/index.js';

const CLOUD = {
  id: 'acme',
  type: 'jira',
  site: 'https://acme.atlassian.net/',
  deployment: 'cloud',
  email: 'dev@acme.test',
  tokenEnv: 'ACME_TOKEN',
};

const ENV = { ACME_TOKEN: 'secret-token' };

/** Minimal fetch double: routes matched by substring of the URL. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', headers: options.headers, body: options.body });
    for (const [pattern, responder] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        const value = typeof responder === 'function' ? responder(calls.length, url, options) : responder;
        const { status = 200, payload = {}, bytes = null } = value;
        return {
          ok: status >= 200 && status < 300,
          status,
          headers: { get: () => null },
          json: async () => payload,
          arrayBuffer: async () => bytes ?? new ArrayBuffer(0),
        };
      }
    }
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
  };
  return { fetch, calls };
}

const ADF_DESCRIPTION = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Steps to reproduce' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Send a voice message' }] },
    { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: 'm1', alt: 'actions.png' } }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Expected: the action row stays visible' }] },
  ],
};

test('the default query survives a localized or custom workflow', () => {
  assert.match(DEFAULT_QUERY, /statusCategory != Done/);
  assert.doesNotMatch(DEFAULT_QUERY, /status not in/);
  // Atlassian's ORDER BY reference: DESC is highest priority first.
  assert.match(DEFAULT_QUERY, /priority DESC/);
});

test('Cloud uses API v3, Basic auth and the JQL search endpoint', async () => {
  const { fetch, calls } = fakeFetch({ '/search/jql': { payload: { issues: [] } } });
  await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).listIssues();

  assert.match(calls[0].url, /\/rest\/api\/3\/search\/jql$/);
  assert.equal(calls[0].method, 'POST');
  assert.equal(
    calls[0].headers.Authorization,
    `Basic ${Buffer.from('dev@acme.test:secret-token').toString('base64')}`,
  );
  assert.deepEqual(JSON.parse(calls[0].body).fields, ['summary', 'status', 'issuetype', 'priority', 'updated']);
});

test('Server and Data Center use API v2, a bearer token and the legacy search', async () => {
  const server = { ...CLOUD, deployment: 'server', site: 'https://jira.internal.example' };
  const { fetch, calls } = fakeFetch({ '/search?': { payload: { issues: [], total: 0, maxResults: 50 } } });
  await createJiraTracker({ tracker: server, fetch, env: ENV }).listIssues();

  assert.match(calls[0].url, /\/rest\/api\/2\/search\?/);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.Authorization, 'Bearer secret-token');
});

test('getIssue asks for comments, attachments and links explicitly', async () => {
  const { fetch, calls } = fakeFetch({
    '/issue/PROJ-1': { payload: { key: 'PROJ-1', fields: { summary: 's', comment: { comments: [] } } } },
  });
  await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-1');

  const issueCall = calls.find((call) => call.url.includes('/issue/PROJ-1'));
  const requested = new URL(issueCall.url).searchParams.get('fields').split(',');
  for (const field of ['comment', 'attachment', 'issuelinks', 'description', 'environment']) {
    assert.ok(requested.includes(field), `expected ${field} in the field list`);
  }
});

test('acceptance criteria and other prose custom fields are read by type, not by site-specific ID', async () => {
  const acceptance = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Close button hides the popup' }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: 'm2', alt: 'popup.png' } }] },
    ],
  };
  const { fetch, calls } = fakeFetch({
    '/rest/api/3/field': {
      payload: [
        { id: 'customfield_11157', name: 'Acceptance Criteria', custom: true, schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
        { id: 'customfield_10400', name: 'Expected Result', custom: true, schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
        { id: 'customfield_10019', name: 'Rank', custom: true, schema: { custom: 'com.pyxis.greenhopper.jira:gh-lexo-rank' } },
      ],
    },
    '/issue/PROJ-2': {
      payload: {
        key: 'PROJ-2',
        fields: { summary: 'Signup popup', customfield_11157: acceptance, customfield_10400: '   ', customfield_10019: '0|i0abc' },
      },
    },
  });

  const issue = await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-2');

  const requested = new URL(calls.find((call) => call.url.includes('/issue/PROJ-2')).url).searchParams.get('fields');
  assert.match(requested, /customfield_11157/);
  assert.doesNotMatch(requested, /customfield_10019/, 'Rank is not prose');
  assert.deepEqual(issue.customFields.map((field) => field.name), ['Acceptance Criteria'], 'empty fields are dropped');
  assert.match(issue.customFields[0].text, /Close button hides the popup/);
  assert.equal(issue.attachmentAnchors.find((anchor) => anchor.filename === 'popup.png').location, 'field:Acceptance Criteria');
  assert.equal(summarizeIntel(issue).hasExpected, true, 'the acceptance criteria count as a stated expectation');
});

test('a thread longer than the embedded page is read in full', async () => {
  const comment = (id) => ({
    id: String(id),
    author: { displayName: 'r' },
    created: `2026-09-05T0${id}:00:00.000+0000`,
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `c${id}` }] }] },
  });
  const { fetch } = fakeFetch({
    '/comment?': { payload: { startAt: 0, maxResults: 100, total: 3, comments: [comment(1), comment(2), comment(3)] } },
    '/issue/PROJ-3': { payload: { key: 'PROJ-3', fields: { summary: 's', comment: { total: 3, comments: [comment(1)] } } } },
  });

  const issue = await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-3');
  assert.deepEqual(issue.comments.map((item) => item.body), ['c1', 'c2', 'c3']);
});

test('an issue is normalized with its comments, links and image anchors', async () => {
  const { fetch } = fakeFetch({
    '/issue/PROJ-482': {
      payload: {
        key: 'PROJ-482',
        fields: {
          summary: 'Message actions unreachable',
          description: ADF_DESCRIPTION,
          issuetype: { name: 'Bug' },
          priority: { name: 'High' },
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          assignee: { displayName: 'Leon' },
          labels: ['mobile'],
          components: [{ name: 'chat' }],
          issuelinks: [{ outwardIssue: { key: 'PROJ-400' } }],
          attachment: [{ id: 9, filename: 'actions.png', mimeType: 'image/png', size: 1, content: 'https://acme.atlassian.net/attach/9' }],
          comment: {
            comments: [
              {
                id: '10',
                author: { displayName: 'Mia' },
                created: '2026-09-05T18:02:00.000+0900',
                updated: '2026-09-05T18:02:00.000+0900',
                body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'branch already started' }] }] },
              },
            ],
          },
          created: '2026-09-01T00:00:00.000+0000',
          updated: '2026-09-05T09:02:00.000+0000',
        },
      },
    },
  });

  const issue = await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-482');

  assert.equal(issue.type, 'Bug');
  assert.equal(issue.statusCategory, 'indeterminate');
  assert.deepEqual(issue.components, ['chat']);
  assert.deepEqual(issue.links.map((link) => link.key), ['PROJ-400']);
  assert.equal(issue.url, 'https://acme.atlassian.net/browse/PROJ-482');
  assert.match(issue.body, /\[image: actions\.png\]/, 'the screenshot is not dropped from the text');
  assert.deepEqual(issue.comments.map((comment) => comment.body), ['branch already started']);

  // Jira sends an offset with no colon; it must land on the same instant as UTC.
  assert.equal(issue.comments[0].createdAt, '2026-09-05T09:02:00.000Z');

  const anchor = issue.attachmentAnchors.find((item) => item.filename === 'actions.png');
  assert.equal(anchor.location, 'description');
  assert.equal(anchor.precedingText, 'Send a voice message');
});

test('comments are paginated and can be filtered by a cutoff', async () => {
  const page = (start, count, hour) => ({
    payload: {
      startAt: start,
      maxResults: count,
      total: 101,
      comments: Array.from({ length: count }, (_, index) => ({
        id: String(start + index),
        author: { displayName: 'r' },
        created: `2026-09-05T${hour}:00:00.000+0000`,
        body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `c${start + index}` }] }] },
      })),
    },
  });

  const { fetch } = fakeFetch({
    'startAt=0': page(0, 100, '08'),
    'startAt=100': page(100, 1, '10'),
  });
  const jira = createJiraTracker({ tracker: CLOUD, fetch, env: ENV });

  assert.equal((await jira.listComments('PROJ-1')).length, 101);

  const recent = await jira.listComments('PROJ-1', { since: '2026-09-05T18:00:00+09:00' });
  assert.deepEqual(recent.map((comment) => comment.body), ['c100']);
});

test('Cloud comments are posted as ADF, Server comments as text', async () => {
  const cloud = fakeFetch({ '/comment': { payload: { id: '7' } } });
  await createJiraTracker({ tracker: CLOUD, fetch: cloud.fetch, env: ENV }).addComment(
    'PROJ-1',
    'Fixed: header overlap.\nPR: https://x/pull/1',
  );
  const cloudBody = JSON.parse(cloud.calls[0].body).body;
  assert.equal(cloudBody.type, 'doc');
  assert.equal(cloudBody.content[0].content.filter((node) => node.type === 'hardBreak').length, 1);

  const server = fakeFetch({ '/comment': { payload: { id: '7' } } });
  await createJiraTracker({
    tracker: { ...CLOUD, deployment: 'server' },
    fetch: server.fetch,
    env: ENV,
  }).addComment('PROJ-1', 'plain text');
  assert.equal(JSON.parse(server.calls[0].body).body, 'plain text');
});

test('an empty comment is refused before the request', async () => {
  const { fetch, calls } = fakeFetch({});
  await assert.rejects(() => createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).addComment('PROJ-1', '  '), {
    code: 'INVALID_INPUT',
  });
  assert.equal(calls.length, 0);
});

test('a rejected credential is AUTH_REQUIRED, not a generic failure', async () => {
  const { fetch } = fakeFetch({ '/issue/': { status: 401 } });
  await assert.rejects(() => createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-1'), {
    code: 'AUTH_REQUIRED',
  });
});

test('a bad JQL reports what Jira said, which is how a wrong status name shows up', async () => {
  const { fetch } = fakeFetch({
    '/search/jql': {
      status: 400,
      payload: { errorMessages: ["The value 'Cancelled' does not exist for the field 'status'."] },
    },
  });
  await assert.rejects(
    () => createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).listIssues({ query: 'status = Cancelled' }),
    { code: 'API_ERROR', message: /does not exist for the field 'status'/ },
  );
});

test('rate limiting is distinguishable from a server error', async () => {
  const { fetch } = fakeFetch({ '/issue/': { status: 429 } });
  await assert.rejects(() => createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).getIssue('PROJ-1'), {
    code: 'RATE_LIMITED',
  });
});

test('a missing credential names the setting to add', async () => {
  const { fetch } = fakeFetch({ '/search/jql': { payload: { issues: [] } } });
  await assert.rejects(() => createJiraTracker({ tracker: CLOUD, fetch, env: {} }).listIssues(), {
    code: 'CONFIG_MISSING',
    message: /ACME_TOKEN is not set/,
  });

  const noSource = { id: 'x', type: 'jira', site: 'https://x.atlassian.net', email: 'a@b.c' };
  await assert.rejects(() => createJiraTracker({ tracker: noSource, fetch, env: {} }).listIssues(), {
    code: 'CONFIG_MISSING',
    message: /tokenEnv.*credentialCommand/,
  });
});

test('a credential can come from a command with quoted arguments, and Jira URLs work as keys', async () => {
  const { fetch, calls } = fakeFetch({
    '/issue/PROJ-482': { payload: { key: 'PROJ-482', fields: { summary: 's', comment: { comments: [] } } } },
  });
  const tracker = { ...CLOUD, tokenEnv: null, credentialCommand: 'op read "op://Private/Jira Token/credential"' };
  const run = (command, args) => {
    assert.deepEqual([command, ...args], ['op', 'read', 'op://Private/Jira Token/credential']);
    return { code: 0, stdout: 'from-keychain\n', stderr: '' };
  };

  const issue = await createJiraTracker({ tracker, fetch, env: {}, run }).getIssue(
    'https://acme.atlassian.net/browse/PROJ-482?focusedCommentId=99',
  );
  assert.equal(issue.key, 'PROJ-482');
  assert.ok(calls.some((call) => call.url.includes('/rest/api/3/issue/PROJ-482?')));
});

test('a transition is looked up by name and refused when unavailable', async () => {
  const { fetch, calls } = fakeFetch({
    '/transitions': (_index, _url, options) =>
      options.method === 'POST'
        ? { status: 204, payload: {} }
        : { payload: { transitions: [{ id: '31', name: 'Start Progress', to: { name: 'In Progress' } }] } },
  });
  const jira = createJiraTracker({ tracker: CLOUD, fetch, env: ENV });

  const done = await jira.transitionIssue('PROJ-1', 'in progress');
  assert.deepEqual(done, { key: 'PROJ-1', transition: 'Start Progress', to: 'In Progress' });
  assert.equal(JSON.parse(calls[1].body).transition.id, '31');

  await assert.rejects(() => jira.transitionIssue('PROJ-1', 'Shipped'), {
    code: 'INVALID_INPUT',
    message: /not an available transition/,
  });
});

test('an attachment is written to disk so the agent can actually read the image', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  // The directory does not exist yet, as with `--download /tmp/i2pr-KEY` on a first run.
  const directory = `${mkdtempSync(`${tmpdir()}/i2pr-`)}/PROJ-482/shots`;

  const { fetch } = fakeFetch({ '/attach/9': { bytes: new TextEncoder().encode('PNGDATA').buffer } });
  const saved = await createJiraTracker({ tracker: CLOUD, fetch, env: ENV }).downloadAttachment(
    { filename: '../../evil name.png', url: 'https://acme.atlassian.net/attach/9' },
    directory,
  );

  assert.equal(readFileSync(saved.path, 'utf8'), 'PNGDATA');
  assert.match(saved.path, /evil name\.png$/, 'the path traversal in the filename is stripped');
});

test('ADF rendering keeps structure and never silently drops an image', () => {
  assert.equal(adfToText(null), '');
  assert.equal(adfToText('wiki markup from Server'), 'wiki markup from Server');
  assert.match(adfToText(ADF_DESCRIPTION), /^### Steps to reproduce/);
  assert.match(adfToText(ADF_DESCRIPTION), /\[image: actions\.png\]/);

  assert.deepEqual(
    attachmentAnchors(ADF_DESCRIPTION).map((anchor) => [anchor.filename, anchor.precedingText]),
    [['actions.png', 'Send a voice message']],
  );
});

test('text survives the round trip through ADF', () => {
  const document = textToAdf('one\ntwo\n\nthree');
  assert.equal(document.content.length, 2);
  assert.equal(adfToText(document), 'one\ntwo\nthree');
});

test('summarizeIntel reports what is present without judging it', () => {
  const intel = summarizeIntel({
    key: 'PROJ-1',
    type: 'Bug',
    title: 'crash on open',
    body: 'Steps to reproduce: tap. Expected: no crash.',
    comments: [{}],
    links: [],
    attachments: [{ filename: 'a.png', readable: false }],
    attachmentAnchors: [],
  });

  assert.equal(intel.hasSteps, true);
  assert.equal(intel.hasExpected, true);
  assert.equal(intel.unreadableAttachments, 1);
  assert.equal(intel.commentCount, 1);
});
