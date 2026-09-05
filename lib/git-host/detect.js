import { ErrorCode, fail, redact } from '../errors.js';
import { run as defaultRun } from '../process.js';

/** Hosts whose provider is unambiguous. Anything else is self-hosted and must be resolved. */
const KNOWN_HOSTS = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
  'dev.azure.com': 'azure',
};

export const SUPPORTED_PROVIDERS = new Set(['github', 'gitlab']);

/**
 * Splits a git remote into host, owner and repository name.
 *
 * Accepts the three forms git itself accepts:
 *   https://host/owner/repo.git
 *   ssh://user@host:2222/owner/repo.git
 *   user@host:owner/repo.git          (scp-like, no port by definition)
 *
 * `owner` keeps every path segment except the last, so a GitLab subgroup path
 * like `group/subgroup/repo` survives. Requiring exactly one slash — as a
 * GitHub-only implementation can get away with — rejects most self-hosted
 * GitLab remotes.
 */
export function parseRemoteUrl(input) {
  const url = String(input ?? '').trim();
  if (!url) fail(ErrorCode.UNSUPPORTED_REMOTE, 'the git remote URL is empty.');

  let host;
  let port = null;
  let rawPath;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      fail(ErrorCode.UNSUPPORTED_REMOTE, `cannot parse the git remote URL: ${redact(url)}`);
    }
    host = parsed.hostname;
    port = parsed.port ? Number(parsed.port) : null;
    rawPath = decodeURIComponent(parsed.pathname);
  } else if (/^[^/\\]+:/.test(url) && !/^[a-zA-Z]:[\\/]/.test(url)) {
    const [hostPart, ...rest] = url.split(':');
    host = hostPart.includes('@') ? hostPart.slice(hostPart.lastIndexOf('@') + 1) : hostPart;
    rawPath = rest.join(':');
  } else {
    fail(ErrorCode.UNSUPPORTED_REMOTE, `cannot parse the git remote URL: ${redact(url)}`);
  }

  const path = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const segments = path.split('/').filter(Boolean);

  if (!host || segments.length < 2) {
    fail(
      ErrorCode.UNSUPPORTED_REMOTE,
      `the git remote must point at OWNER/REPO; parsed "${redact(path)}" on host "${host || '?'}".`,
      { host, path: redact(path) },
    );
  }

  const name = segments.at(-1);
  const owner = segments.slice(0, -1).join('/');

  return {
    host: host.toLowerCase(),
    port,
    owner,
    name,
    slug: `${owner}/${name}`,
    /** Credential-free form, safe to print. */
    remoteUrl: redact(url),
  };
}

/** Provider for a host that needs no configuration or probing. */
export function knownProvider(host) {
  return KNOWN_HOSTS[String(host ?? '').toLowerCase()] ?? null;
}

/**
 * Resolves the provider for any host.
 *
 * A self-hosted host is genuinely ambiguous, so the order is: an explicit
 * mapping the user configured, then which CLI is authenticated for that host,
 * then the hostname itself. Assuming GitHub for every unknown host — which is
 * the shortcut a GitHub-first implementation takes — silently misroutes every
 * self-hosted GitLab.
 */
export function resolveProvider(host, { hosts = {}, run = defaultRun, probe = true } = {}) {
  const lowered = String(host ?? '').toLowerCase();

  const configured = hosts[lowered];
  if (configured) {
    if (!SUPPORTED_PROVIDERS.has(configured)) {
      fail(ErrorCode.NOT_SUPPORTED, `provider "${configured}" is configured for ${lowered} but is not implemented.`, {
        host: lowered,
        provider: configured,
      });
    }
    return { provider: configured, via: 'config' };
  }

  const known = knownProvider(lowered);
  if (known) {
    if (!SUPPORTED_PROVIDERS.has(known)) {
      fail(
        ErrorCode.NOT_SUPPORTED,
        `${lowered} is a ${known} host, which is not supported yet. Supported: ${[...SUPPORTED_PROVIDERS].join(', ')}.`,
        { host: lowered, provider: known },
      );
    }
    return { provider: known, via: 'known-host' };
  }

  if (probe) {
    if (run('gh', ['auth', 'status', '--hostname', lowered]).code === 0) {
      return { provider: 'github', via: 'gh-auth' };
    }
    if (run('glab', ['auth', 'status', '--hostname', lowered]).code === 0) {
      return { provider: 'gitlab', via: 'glab-auth' };
    }
  }

  if (/(^|\.)gitlab\./.test(lowered) || lowered.startsWith('gitlab.')) {
    return { provider: 'gitlab', via: 'hostname' };
  }
  if (/(^|\.)(github|ghe)\./.test(lowered)) {
    return { provider: 'github', via: 'hostname' };
  }

  fail(
    ErrorCode.UNSUPPORTED_REMOTE,
    `cannot tell whether ${lowered} is GitHub or GitLab. Authenticate its CLI (gh auth login --hostname ${lowered}), or map it in your config under "hosts".`,
    { host: lowered },
  );
}

/**
 * Reads the default branch the remote advertises.
 *
 * This deliberately ignores configuration. Setup asks the user to confirm the
 * detected branch, so letting a configured value feed back into detection would
 * make the question circular and confirm whatever was already written.
 */
export function detectDefaultBranch({ cwd, remoteName = 'origin', run = defaultRun }) {
  const symbolic = run('git', ['symbolic-ref', `refs/remotes/${remoteName}/HEAD`], { cwd });
  if (symbolic.code === 0) {
    const ref = symbolic.stdout.trim();
    const branch = ref.replace(`refs/remotes/${remoteName}/`, '');
    if (branch && branch !== ref) return { branch, via: 'remote-head' };
  }

  const remoteShow = run('git', ['ls-remote', '--symref', remoteName, 'HEAD'], { cwd });
  if (remoteShow.code === 0) {
    const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(remoteShow.stdout);
    if (match) return { branch: match[1], via: 'ls-remote' };
  }

  return { branch: null, via: 'unresolved' };
}

/**
 * Detects the repository from the git remote.
 *
 * Returns `defaultBranch: null` when the remote does not advertise one, leaving
 * the decision to the caller. There is no fallback branch name.
 */
export function detectRepository({
  cwd = process.cwd(),
  remoteName = 'origin',
  expectedHost = null,
  hosts = {},
  run = defaultRun,
  probe = true,
} = {}) {
  const push = run('git', ['remote', 'get-url', '--push', remoteName], { cwd });
  const fetch = push.code === 0 ? push : run('git', ['remote', 'get-url', remoteName], { cwd });
  if (fetch.code !== 0 || !fetch.stdout.trim()) {
    fail(ErrorCode.UNSUPPORTED_REMOTE, `no git remote named "${remoteName}" in ${cwd}.`, { remoteName, cwd });
  }

  const parsed = parseRemoteUrl(fetch.stdout.trim());

  if (expectedHost && expectedHost.toLowerCase() !== parsed.host) {
    fail(
      ErrorCode.REMOTE_MISMATCH,
      `expectedHost is "${expectedHost}" but remote "${remoteName}" points at "${parsed.host}".`,
      { expectedHost, host: parsed.host },
    );
  }

  const { provider, via } = resolveProvider(parsed.host, { hosts, run, probe });
  const { branch, via: branchVia } = detectDefaultBranch({ cwd, remoteName, run });

  return {
    ...parsed,
    provider,
    providerVia: via,
    remoteName,
    defaultBranch: branch,
    defaultBranchVia: branchVia,
  };
}
