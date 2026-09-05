/**
 * Stable error codes and output redaction.
 *
 * Codes are part of the CLI contract: an agent reads them to decide whether to
 * retry, ask the user something, or stop. Never reword a code; add a new one.
 */

export const ErrorCode = {
  CONFIG_MISSING: 'CONFIG_MISSING',
  CONFIG_INVALID: 'CONFIG_INVALID',
  MISSING_DEPENDENCY: 'MISSING_DEPENDENCY',
  UNSUPPORTED_REMOTE: 'UNSUPPORTED_REMOTE',
  REMOTE_MISMATCH: 'REMOTE_MISMATCH',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  ISSUE_NOT_FOUND: 'ISSUE_NOT_FOUND',
  PR_NOT_FOUND: 'PR_NOT_FOUND',
  BRANCH_NOT_PUSHED: 'BRANCH_NOT_PUSHED',
  DIRTY_WORKTREE: 'DIRTY_WORKTREE',
  API_ERROR: 'API_ERROR',
  RATE_LIMITED: 'RATE_LIMITED',
  NOT_SUPPORTED: 'NOT_SUPPORTED',
  INVALID_INPUT: 'INVALID_INPUT',
};

export class IssueToPrError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'IssueToPrError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, ...this.details } };
  }
}

export function fail(code, message, details) {
  throw new IssueToPrError(code, message, details);
}

/**
 * Patterns for values that must never reach stdout, stderr, or an error message.
 * Ordered most specific first so a known token shape wins over the generic
 * high-entropy rule, which is deliberately conservative to avoid mangling
 * legitimate output like commit SHAs.
 */
const SECRET_PATTERNS = [
  // Credentials embedded in a URL: https://user:token@host/path
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1'],
  // Authorization headers
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  // Vendor-prefixed tokens
  [/\bATATT[A-Za-z0-9._~+/=-]{10,}/g, '[redacted]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  // Long base64url runs that carry mixed case, digits and padding characters.
  // A hex-only string of the same length (a git SHA) does not match.
  [/\b(?=[A-Za-z0-9_+/=-]*[A-Z])(?=[A-Za-z0-9_+/=-]*[a-z])(?=[A-Za-z0-9_+/=-]*\d)[A-Za-z0-9_+/=-]{40,}\b/g, '[redacted]'],
];

export function redact(input) {
  let text = typeof input === 'string' ? input : String(input ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

/**
 * Redacts, collapses to one line, and truncates. Used for third-party error
 * output, where the useful part is the first sentence and the tail is often a
 * full response body.
 */
export function brief(input, limit = 300) {
  const text = redact(input).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
