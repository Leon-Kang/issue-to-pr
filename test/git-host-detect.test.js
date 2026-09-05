import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRemoteUrl,
  knownProvider,
  resolveProvider,
  detectDefaultBranch,
  detectRepository,
} from '../lib/git-host/detect.js';

/** Stub runner: matches on the joined argv, returns { code, stdout }. */
function stubRun(routes) {
  return (command, args) => {
    const key = [command, ...args].join(' ');
    for (const [pattern, response] of Object.entries(routes)) {
      if (key === pattern || key.startsWith(`${pattern} `)) {
        return { code: 0, stdout: '', stderr: '', ...response };
      }
    }
    return { code: 1, stdout: '', stderr: `no stub for: ${key}` };
  };
}

test('parses the three remote forms git accepts', () => {
  for (const url of [
    'https://github.com/acme/web.git',
    'ssh://git@github.com/acme/web.git',
    'git@github.com:acme/web.git',
  ]) {
    const parsed = parseRemoteUrl(url);
    assert.equal(parsed.host, 'github.com', url);
    assert.equal(parsed.owner, 'acme', url);
    assert.equal(parsed.name, 'web', url);
    assert.equal(parsed.slug, 'acme/web', url);
  }
});

test('keeps a GitLab subgroup path intact', () => {
  const parsed = parseRemoteUrl('git@gitlab.example.com:platform/backend/payments.git');
  assert.equal(parsed.owner, 'platform/backend');
  assert.equal(parsed.name, 'payments');
  assert.equal(parsed.slug, 'platform/backend/payments');
});

test('reads a custom SSH username and a port', () => {
  const scp = parseRemoteUrl('deploy@ghe.example.com:acme/web.git');
  assert.equal(scp.host, 'ghe.example.com');
  assert.equal(scp.owner, 'acme');
  assert.equal(scp.port, null);

  const withPort = parseRemoteUrl('ssh://git@ghe.example.com:2222/acme/web.git');
  assert.equal(withPort.host, 'ghe.example.com');
  assert.equal(withPort.port, 2222);
});

test('redacts credentials from the remote it echoes back', () => {
  const parsed = parseRemoteUrl('https://leon:ghp_abcdefghijklmnopqrstuvwxyz01@ghe.example.com/acme/web.git');
  assert.equal(parsed.remoteUrl, 'https://ghe.example.com/acme/web.git');
  assert.ok(!parsed.remoteUrl.includes('ghp_'));
});

test('normalizes the host case and strips the .git suffix', () => {
  const parsed = parseRemoteUrl('https://GitHub.COM/Acme/Web.git');
  assert.equal(parsed.host, 'github.com');
  assert.equal(parsed.slug, 'Acme/Web', 'owner and name keep their case');
});

test('rejects a remote that is not owner/repo', () => {
  for (const url of ['', 'https://github.com/acme', 'not-a-url', '/local/path/repo']) {
    assert.throws(() => parseRemoteUrl(url), { code: 'UNSUPPORTED_REMOTE' }, `expected rejection for "${url}"`);
  }
});

test('known hosts resolve without probing', () => {
  assert.equal(knownProvider('github.com'), 'github');
  assert.equal(knownProvider('gitlab.com'), 'gitlab');
  assert.equal(knownProvider('bitbucket.org'), 'bitbucket');
  assert.equal(knownProvider('ghe.example.com'), null);

  const never = () => assert.fail('should not probe a known host');
  assert.deepEqual(resolveProvider('gitlab.com', { run: never }), { provider: 'gitlab', via: 'known-host' });
});

test('an unimplemented provider fails loudly instead of being treated as GitHub', () => {
  assert.throws(() => resolveProvider('bitbucket.org', { probe: false }), {
    code: 'NOT_SUPPORTED',
    message: /bitbucket/,
  });
});

test('a configured host mapping wins over probing', () => {
  const never = () => assert.fail('should not probe when the host is mapped');
  assert.deepEqual(resolveProvider('code.internal', { hosts: { 'code.internal': 'gitlab' }, run: never }), {
    provider: 'gitlab',
    via: 'config',
  });
});

test('a self-hosted host is resolved by which CLI is authenticated for it', () => {
  const ghAuthed = stubRun({ 'gh auth status --hostname ghe.example.com': { code: 0 } });
  assert.deepEqual(resolveProvider('ghe.example.com', { run: ghAuthed }), {
    provider: 'github',
    via: 'gh-auth',
  });

  const glabAuthed = stubRun({ 'glab auth status --hostname code.internal': { code: 0 } });
  assert.deepEqual(resolveProvider('code.internal', { run: glabAuthed }), {
    provider: 'gitlab',
    via: 'glab-auth',
  });
});

test('a self-hosted GitLab is not silently misrouted to GitHub', () => {
  const nothingAuthed = stubRun({});
  assert.deepEqual(resolveProvider('gitlab.internal.example', { run: nothingAuthed }), {
    provider: 'gitlab',
    via: 'hostname',
  });
  assert.deepEqual(resolveProvider('ghe.example.com', { run: nothingAuthed }), {
    provider: 'github',
    via: 'hostname',
  });
});

test('an unrecognizable host asks the user instead of guessing', () => {
  assert.throws(() => resolveProvider('code.internal', { run: stubRun({}) }), {
    code: 'UNSUPPORTED_REMOTE',
    message: /gh auth login --hostname code\.internal/,
  });
});

test('the default branch comes from the remote, not from a fallback', () => {
  const fromHead = stubRun({
    'git symbolic-ref refs/remotes/origin/HEAD': { stdout: 'refs/remotes/origin/main\n' },
  });
  assert.deepEqual(detectDefaultBranch({ cwd: '/r', run: fromHead }), { branch: 'main', via: 'remote-head' });

  const fromLsRemote = stubRun({
    'git ls-remote --symref origin HEAD': { stdout: 'ref: refs/heads/trunk\tHEAD\nabc123\tHEAD\n' },
  });
  assert.deepEqual(detectDefaultBranch({ cwd: '/r', run: fromLsRemote }), { branch: 'trunk', via: 'ls-remote' });

  assert.deepEqual(detectDefaultBranch({ cwd: '/r', run: stubRun({}) }), { branch: null, via: 'unresolved' });
});

test('detectRepository combines remote, provider and default branch', () => {
  const run = stubRun({
    'git remote get-url --push origin': { stdout: 'git@github.com:acme/web.git\n' },
    'git symbolic-ref refs/remotes/origin/HEAD': { stdout: 'refs/remotes/origin/main\n' },
  });
  const repo = detectRepository({ cwd: '/r', run });

  assert.equal(repo.provider, 'github');
  assert.equal(repo.slug, 'acme/web');
  assert.equal(repo.remoteName, 'origin');
  assert.equal(repo.defaultBranch, 'main');
  assert.equal(repo.defaultBranchVia, 'remote-head');
});

test('detectRepository honours a non-default remote name', () => {
  const run = stubRun({
    'git remote get-url --push upstream': { stdout: 'https://gitlab.com/group/sub/app.git\n' },
    'git symbolic-ref refs/remotes/upstream/HEAD': { stdout: 'refs/remotes/upstream/develop\n' },
  });
  const repo = detectRepository({ cwd: '/r', remoteName: 'upstream', run });

  assert.equal(repo.provider, 'gitlab');
  assert.equal(repo.owner, 'group/sub');
  assert.equal(repo.defaultBranch, 'develop');
});

test('a missing remote names the directory it looked in', () => {
  assert.throws(() => detectRepository({ cwd: '/somewhere', run: stubRun({}) }), {
    code: 'UNSUPPORTED_REMOTE',
    message: /no git remote named "origin" in \/somewhere/,
  });
});

test('expectedHost guards against acting on the wrong repository', () => {
  const run = stubRun({ 'git remote get-url --push origin': { stdout: 'git@github.com:acme/web.git\n' } });
  assert.throws(() => detectRepository({ cwd: '/r', expectedHost: 'ghe.example.com', run }), {
    code: 'REMOTE_MISMATCH',
    message: /points at "github\.com"/,
  });
});

test('detection falls back to the fetch URL when no push URL is set', () => {
  const run = stubRun({
    'git remote get-url origin': { stdout: 'git@github.com:acme/web.git\n' },
    'git symbolic-ref refs/remotes/origin/HEAD': { stdout: 'refs/remotes/origin/main\n' },
  });
  assert.equal(detectRepository({ cwd: '/r', run }).slug, 'acme/web');
});
