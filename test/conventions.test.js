import test from 'node:test';
import assert from 'node:assert/strict';

import {
  render,
  slugify,
  branchName,
  commitMessage,
  pullRequestTitle,
  resolvePrBodySource,
  checkComment,
  testUrl,
  BUILT_IN_PR_BODY,
} from '../lib/conventions/index.js';
import { detectToolchain } from '../lib/toolchain/index.js';
import { DEFAULT_CONFIG } from '../lib/config/defaults.js';

const conventions = DEFAULT_CONFIG.conventions;
const bug = { key: 'PROJ-482', type: 'Bug', title: 'Message actions unreachable on voice messages' };
const story = { key: 'PROJ-500', type: 'Story', title: 'Add OAuth2 support to the API' };

function fakeFs(files) {
  return { read: (file) => files[file] ?? null, exists: (file) => file in files };
}

test('an empty placeholder does not leave punctuation behind', () => {
  assert.equal(render('{type}({scope}): {key} {subject}', { type: 'fix', scope: null, key: 'P-1', subject: 'x' }), 'fix: P-1 x');
  assert.equal(render('{type}({scope}): {key} {subject}', { type: 'fix', scope: 'web', key: 'P-1', subject: 'x' }), 'fix(web): P-1 x');
  assert.equal(render('{type}/{key}-{slug}', { type: 'fix', key: 'P-1', slug: '' }), 'fix/P-1');
});

test('slugify keeps the first few words and drops the key', () => {
  assert.equal(slugify('Message actions unreachable on voice messages', { words: 5 }), 'message-actions-unreachable-on-voice');
  assert.equal(slugify('PROJ-1: fix the header', { words: 5, stripKey: 'PROJ-1' }), 'fix-the-header');
  assert.equal(slugify("Don't break the build", { words: 3 }), 'dont-break-the');
});

test('a CJK-only summary yields an empty slug instead of mangled output', () => {
  assert.equal(slugify('ヘッダーが重なる'), '');
  assert.equal(slugify('修复导航栏重叠'), '');
  assert.equal(branchName({ issue: { key: 'PROJ-1', type: 'Bug', title: '修复导航栏重叠' }, conventions }), 'fix/PROJ-1');
});

test('the branch prefix follows the issue type by default', () => {
  assert.equal(branchName({ issue: bug, conventions }), 'fix/PROJ-482-message-actions-unreachable-on-voice');
  assert.equal(branchName({ issue: story, conventions }), 'feature/PROJ-500-add-oauth2-support-to-the');
  assert.equal(branchName({ issue: { ...bug, type: 'Task' }, conventions }), 'chore/PROJ-482-message-actions-unreachable-on-voice');
  assert.equal(branchName({ issue: { ...bug, type: 'Unknown Type' }, conventions }), 'feature/PROJ-482-message-actions-unreachable-on-voice');
});

test('a team that wants everything under feature/ configures it, rather than patching the skill', () => {
  const everything = {
    ...conventions,
    branch: { ...conventions.branch, typeMap: { default: 'feature' } },
  };
  assert.equal(branchName({ issue: bug, conventions: everything }), 'feature/PROJ-482-message-actions-unreachable-on-voice');
  assert.equal(branchName({ issue: story, conventions: everything }), 'feature/PROJ-500-add-oauth2-support-to-the');
});

test('a custom branch template is honoured', () => {
  const custom = {
    ...conventions,
    branch: { ...conventions.branch, template: '{user}/{key}', slugWords: 5, maxLength: 80 },
  };
  assert.equal(branchName({ issue: bug, conventions: custom, overrides: { user: 'leon' } }), 'leon/PROJ-482');
});

test('branch names are truncated and validated', () => {
  const long = { key: 'PROJ-1', type: 'Bug', title: 'a'.repeat(200) };
  const short = { ...conventions, branch: { ...conventions.branch, maxLength: 20 } };
  assert.equal(branchName({ issue: long, conventions: short }).length <= 20, true);

  assert.throws(
    () => branchName({ issue: bug, conventions, overrides: { slug: 'has space', type: 'fix' } }),
    { code: 'INVALID_INPUT', message: /not a valid git branch name/ },
  );
});

test('the commit message carries the key and degrades without a scope', () => {
  assert.equal(
    commitMessage({ issue: bug, conventions, scope: 'client', subject: 'keep the action row visible' }),
    'fix(client): PROJ-482 keep the action row visible',
  );
  assert.equal(
    commitMessage({ issue: story, conventions, subject: 'add OAuth2' }),
    'feat: PROJ-500 add OAuth2',
  );
});

test('a team convention with a module segment is a template, not a code change', () => {
  const withModule = {
    ...conventions,
    commit: { ...conventions.commit, template: '{type}({scope}): {key} {module} - {subject}' },
  };
  assert.equal(
    commitMessage({ issue: bug, conventions: withModule, scope: 'client', module: 'chat', subject: 'fix overlap' }),
    'fix(client): PROJ-482 chat - fix overlap',
  );
  // The same template with no module must not leave a dangling separator.
  assert.equal(
    commitMessage({ issue: bug, conventions: withModule, scope: 'client', subject: 'fix overlap' }),
    'fix(client): PROJ-482 fix overlap',
  );
});

test('an over-long subject is truncated rather than rejected', () => {
  const message = commitMessage({ issue: bug, conventions, scope: 'client', subject: 'x'.repeat(200) });
  assert.equal(message.length, conventions.commit.maxSubjectLength);
  assert.ok(message.endsWith('…'));
});

test('the pull request title uses the commit convention', () => {
  assert.equal(
    pullRequestTitle({ issue: bug, conventions, scope: 'client', subject: 'keep the action row visible' }),
    'fix(client): PROJ-482 keep the action row visible',
  );
});

test("a repository's own pull request template wins over the built-in layout", () => {
  const fs = fakeFs({ '/repo/.github/pull_request_template.md': '## Why\n\n## QA checklist\n- [ ] tested' });
  const source = resolvePrBodySource({ conventions, repoRoot: '/repo', fs });

  assert.equal(source.mode, 'repo');
  assert.equal(source.path, '.github/pull_request_template.md');
  assert.match(source.template, /QA checklist/);
});

test('the built-in layout is used when the repository has no template', () => {
  const source = resolvePrBodySource({ conventions, repoRoot: '/repo', fs: fakeFs({}) });
  assert.equal(source.mode, 'built-in');
  assert.equal(source.template, BUILT_IN_PR_BODY);
});

test('adoptRepoTemplate can be turned off, and an explicit template can be named', () => {
  const fs = fakeFs({
    '/repo/.github/pull_request_template.md': 'repo one',
    '/repo/docs/pr.md': 'ours',
  });

  const ignored = { ...conventions, pr: { ...conventions.pr, adoptRepoTemplate: false } };
  assert.equal(resolvePrBodySource({ conventions: ignored, repoRoot: '/repo', fs }).mode, 'built-in');

  const explicit = { ...conventions, pr: { ...conventions.pr, bodyTemplate: 'docs/pr.md' } };
  assert.equal(resolvePrBodySource({ conventions: explicit, repoRoot: '/repo', fs }).template, 'ours');

  const missing = { ...conventions, pr: { ...conventions.pr, bodyTemplate: 'docs/nope.md' } };
  assert.throws(() => resolvePrBodySource({ conventions: missing, repoRoot: '/repo', fs }), {
    code: 'CONFIG_INVALID',
  });
});

test('comment limits are reported, not enforced', () => {
  const good = checkComment('Fixed: header overlap on mobile nav.\nPR: https://x/pull/1', conventions);
  assert.equal(good.ok, true);
  assert.equal(good.lines, 2);

  const bad = checkComment('one\ntwo\nthree\nfour\nPlease review and let me know if you have questions.', conventions);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some((violation) => violation.includes('limit is 3')));
  assert.ok(bad.violations.some((violation) => violation.includes('please review')));
});

test('the preview URL accepts both the new and the legacy placeholder', () => {
  assert.equal(testUrl('https://preview-{number}.app.dev/', 'PROJ-456'), 'https://preview-456.app.dev/');
  assert.equal(testUrl('https://preview-{TICKET_NUMBER}.app.dev/', 'PROJ-456'), 'https://preview-456.app.dev/');
  assert.equal(testUrl(null, 'PROJ-1'), null);
});

test('the JavaScript package manager comes from the lockfile, not from a preference', () => {
  const manifest = JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .', format: 'prettier -w .' } });

  for (const [lockfile, expected] of [
    ['pnpm-lock.yaml', 'pnpm run test'],
    ['yarn.lock', 'yarn run test'],
    ['bun.lockb', 'bun run test'],
    ['package-lock.json', 'npm test'],
  ]) {
    const detected = detectToolchain({
      cwd: '/r',
      fs: fakeFs({ '/r/package.json': manifest, [`/r/${lockfile}`]: '' }),
    });
    assert.equal(detected.test.command, expected, lockfile);
    assert.equal(detected.ecosystem, 'javascript');
  }
});

test('a script that does not exist is reported as absent instead of invented', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({ '/r/package.json': JSON.stringify({ scripts: { build: 'tsc' } }), '/r/yarn.lock': '' }),
  });
  assert.equal(detected.test.command, null);
  assert.equal(detected.lint.command, null);
});

test('non-JavaScript ecosystems are detected', () => {
  const cases = [
    [{ '/r/go.mod': 'module x' }, 'go', 'go test ./...'],
    [{ '/r/Cargo.toml': '[package]' }, 'rust', 'cargo test'],
    [{ '/r/pyproject.toml': '[tool.ruff]\n', '/r/uv.lock': '' }, 'python', 'uv run pytest -q'],
    [{ '/r/pyproject.toml': '[project]\n' }, 'python', 'pytest -q'],
    [{ '/r/build.gradle': '' }, 'java', './gradlew test'],
    [{ '/r/mix.exs': '' }, 'elixir', 'mix test'],
    [{ '/r/Makefile': 'test:\n\tgo test ./...\nlint:\n\tvet' }, 'make', 'make test'],
  ];

  for (const [files, ecosystem, testCommand] of cases) {
    const detected = detectToolchain({ cwd: '/r', fs: fakeFs(files) });
    assert.equal(detected.ecosystem, ecosystem, JSON.stringify(files));
    assert.equal(detected.test.command, testCommand, JSON.stringify(files));
  }
});

test('ruff is only offered when the project actually configures it', () => {
  const withRuff = detectToolchain({ cwd: '/r', fs: fakeFs({ '/r/pyproject.toml': '[tool.ruff.lint]' }) });
  assert.equal(withRuff.lint.command, 'ruff check .');

  const without = detectToolchain({ cwd: '/r', fs: fakeFs({ '/r/pyproject.toml': '[project]' }) });
  assert.equal(without.lint.command, null);
});

test('a configured command overrides detection and says so', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({ '/r/package.json': JSON.stringify({ scripts: { test: 'vitest' } }), '/r/yarn.lock': '' }),
    commands: { test: 'scripts/ci-test.sh', lint: 'scripts/lint-changed.sh' },
  });

  assert.deepEqual(detected.test, { command: 'scripts/ci-test.sh', source: 'config' });
  assert.deepEqual(detected.lint, { command: 'scripts/lint-changed.sh', source: 'config' });
});

test('a polyglot repository reports every ecosystem it found', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({
      '/r/package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
      '/r/pnpm-lock.yaml': '',
      '/r/go.mod': 'module x',
    }),
  });

  assert.deepEqual(detected.ecosystems, ['javascript', 'go']);
  assert.equal(detected.test.command, 'pnpm run test');
  assert.equal(detected.lint.command, null, 'a gap is not filled with another language');
  assert.equal(detected.others.find((other) => other.ecosystem === 'go').lint, 'go vet ./...');
});

test('a JavaScript repository with a Rust crate does not borrow cargo for lint and format', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({
      '/r/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      '/r/yarn.lock': '',
      '/r/Cargo.toml': '[package]',
    }),
  });

  assert.equal(detected.ecosystem, 'javascript');
  assert.equal(detected.test.command, 'yarn run test');
  assert.equal(detected.lint.command, null);
  assert.equal(detected.format.command, null);
});

test('detects typecheck and lint:src scripts in TypeScript workspaces', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({
      '/r/package.json': JSON.stringify({
        scripts: { test: 'jest', 'lint:tsc': 'tsc --noEmit', 'lint:src': 'biome lint .' },
      }),
      '/r/yarn.lock': '',
    }),
  });

  assert.equal(detected.typecheck.command, 'yarn run lint:tsc');
  assert.equal(detected.lint.command, 'yarn run lint:src');
});

test('GitHub issue references and Jira URLs normalize cleanly in branch and commit templates', () => {
  assert.equal(
    branchName({ issue: { key: 'acme/web#42', type: 'Bug', title: 'Fix header' }, conventions }),
    'fix/42-fix-header',
  );
  assert.equal(
    branchName({
      issue: { key: 'https://acme.atlassian.net/browse/PROJ-482?focusedCommentId=1', type: 'Story', title: 'Popup' },
      conventions,
    }),
    'feature/PROJ-482-popup',
  );
  assert.equal(
    commitMessage({ issue: { key: 'https://github.com/acme/web/issues/42', type: 'Bug', title: 'Fix' }, conventions, scope: 'ui', subject: 'fix modal' }),
    'fix(ui): #42 fix modal',
  );
  assert.throws(
    () => resolvePrBodySource({ conventions: { ...conventions, pr: { ...conventions.pr, bodyTemplate: 'docs/pr.md' } }, repoRoot: null, fs: fakeFs({}) }),
    { code: 'CONFIG_INVALID' },
  );
});

test('the ecosystem that carries the tests is primary, even behind a tooling package.json', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({ '/r/package.json': JSON.stringify({ scripts: { prepare: 'husky' } }), '/r/go.mod': 'module x' }),
  });

  assert.deepEqual(detected.ecosystems, ['go', 'javascript']);
  assert.equal(detected.test.command, 'go test ./...');
  assert.equal(detected.lint.command, 'go vet ./...');
});

test('a Makefile target fills a gap the primary ecosystem leaves', () => {
  const detected = detectToolchain({
    cwd: '/r',
    fs: fakeFs({
      '/r/package.json': JSON.stringify({ scripts: { test: 'vitest', lint: 'eslint .' } }),
      '/r/pnpm-lock.yaml': '',
      '/r/Makefile': 'fmt:\n\tprettier --write .\n',
    }),
  });

  assert.equal(detected.lint.command, 'pnpm run lint');
  assert.deepEqual(detected.format, { command: 'make fmt', source: 'Makefile' });
});

test('an unrecognized repository returns nulls rather than a guess', () => {
  const detected = detectToolchain({ cwd: '/r', fs: fakeFs({ '/r/README.md': '' }) });
  assert.equal(detected.ecosystem, null);
  assert.equal(detected.test.command, null);
});
