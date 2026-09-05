import test from 'node:test';
import assert from 'node:assert/strict';

import { ErrorCode, IssueToPrError, fail, redact, brief } from '../lib/errors.js';

test('errors carry a stable code and serialize for --format json', () => {
  const error = new IssueToPrError(ErrorCode.PR_NOT_FOUND, 'no open pull request', { branch: 'x' });
  assert.equal(error.code, 'PR_NOT_FOUND');
  assert.deepEqual(error.toJSON(), {
    error: { code: 'PR_NOT_FOUND', message: 'no open pull request', branch: 'x' },
  });
});

test('fail throws the typed error', () => {
  assert.throws(() => fail(ErrorCode.INVALID_INPUT, 'bad flag'), {
    name: 'IssueToPrError',
    code: 'INVALID_INPUT',
    message: 'bad flag',
  });
});

test('strips credentials embedded in a remote URL', () => {
  assert.equal(
    redact('fatal: could not read https://leon:ATATT3xFfGF0abcdefghijklmnop@jira.example.com/rest'),
    'fatal: could not read https://jira.example.com/rest',
  );
  assert.equal(redact('ssh://git@ghe.example.com/acme/web.git'), 'ssh://ghe.example.com/acme/web.git');
});

test('strips authorization headers and vendor tokens', () => {
  assert.equal(redact('Authorization: Bearer glpat-abcdefghijklmnopqrst'), 'Authorization: Bearer [redacted]');
  assert.equal(redact('Basic bGVvbjpzZWNyZXQtdmFsdWU='), 'Basic [redacted]');
  assert.equal(redact('token ghp_abcdefghijklmnopqrstuvwxyz0123'), 'token [redacted]');
  assert.equal(redact('used github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz'), 'used [redacted]');
  assert.equal(redact('ATATT3xFfGF0T4abcdefghijklmnopqrstuv leaked'), '[redacted] leaked');
});

test('leaves a git SHA alone while catching a high-entropy token', () => {
  const sha = 'e83c5163316f89bfbde7d9ab23ca2e25604af290';
  assert.equal(redact(`commit ${sha}`), `commit ${sha}`);

  const token = 'aB3dEfGh1jKlMnOpQrStUvWxYz0123456789AbCdEf';
  assert.equal(redact(`secret ${token}`), 'secret [redacted]');
});

test('brief redacts, flattens and truncates', () => {
  assert.equal(brief('line one\n  line two'), 'line one line two');

  const long = brief('x'.repeat(500));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));

  assert.equal(brief('failed: https://u:pw123456@host/x\nretry'), 'failed: https://host/x retry');
});

test('brief tolerates non-string input', () => {
  assert.equal(brief(undefined), '');
  assert.equal(brief(new Error('boom')), 'Error: boom');
});
