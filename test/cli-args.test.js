import test from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, validateFlags } from '../lib/cli-args.js';

test('supports --flag=value without consuming the next positional token', () => {
  const parsed = parseArgs(['--format=json', 'repo', 'detect']);
  assert.deepEqual(parsed.positional, ['repo', 'detect']);
  assert.equal(parsed.flags.format, 'json');
});

test('boolean flags never consume a following positional argument', () => {
  const parsed = parseArgs(['issue', 'get', '--no-comments', 'PROJ-482']);
  assert.deepEqual(parsed.positional, ['issue', 'get', 'PROJ-482']);
  assert.equal(parsed.flags.comments, false);

  const feedback = parseArgs(['pr', 'feedback', '--include-resolved', '--since=2026-09-05T10:00:00Z']);
  assert.deepEqual(feedback.positional, ['pr', 'feedback']);
  assert.equal(feedback.flags['include-resolved'], true);
  assert.equal(feedback.flags.since, '2026-09-05T10:00:00Z');
});

test('supports --set path=value and --set=path=value', () => {
  const parsed = parseArgs(['--set', 'repo.targetBranch=main', '--set=conventions.pr.draft=false', 'config', 'show']);
  assert.deepEqual(parsed.overrides, {
    'repo.targetBranch': 'main',
    'conventions.pr.draft': 'false',
  });
  assert.throws(() => parseArgs(['--set', 'missing-equals']), { code: 'INVALID_INPUT' });
});

test('rejects unknown flags and invalid --format values with usage', () => {
  const { flags } = parseArgs(['pr', 'feedback', '--since-date', '2026-01-01']);
  assert.throws(
    () => validateFlags(flags, ['source', 'pr', 'since', 'include-resolved', 'include-self'], 'i2pr pr feedback [--since ISO]'),
    { code: 'INVALID_INPUT', message: /unknown option "--since-date"/ },
  );

  assert.throws(
    () => validateFlags({ format: 'yaml' }, []),
    { code: 'INVALID_INPUT', message: /--format must be "text" or "json"/ },
  );

  const missingSince = parseArgs(['pr', 'feedback', '--since', '--format', 'json']);
  assert.throws(
    () => validateFlags(missingSince.flags, ['source', 'pr', 'since', 'include-resolved', 'include-self'], 'i2pr pr feedback [--since ISO]'),
    { code: 'INVALID_INPUT', message: /--since requires a value/ },
  );

  const missingLimit = parseArgs(['issue', 'list', '--limit']);
  assert.throws(
    () => validateFlags(missingLimit.flags, ['query', 'limit', 'tracker'], 'i2pr issue list [--limit N]'),
    { code: 'INVALID_INPUT', message: /--limit requires a value/ },
  );
});
