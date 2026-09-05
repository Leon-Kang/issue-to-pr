import test from 'node:test';
import assert from 'node:assert/strict';

import { toEpochMs, toUtcIso, isAfter, byTimestamp } from '../lib/time.js';

test('the same instant in three notations compares equal', () => {
  const git = '2026-09-05T18:02:00+09:00';
  const jira = '2026-09-05T09:02:00.000+0000';
  const github = '2026-09-05T09:02:00Z';

  assert.equal(toEpochMs(git), toEpochMs(github));
  assert.equal(toEpochMs(jira), toEpochMs(github));

  // The defect this module exists to prevent: lexical comparison of the same
  // instant claims the offset form is later.
  assert.ok(git > github, 'precondition: string comparison is wrong here');
  assert.equal(isAfter(github, git), false);
  assert.equal(isAfter(git, github), false);
});

test('parses an offset without a colon, as Jira sends it', () => {
  assert.equal(toEpochMs('2026-09-05T09:02:00.000+0900'), toEpochMs('2026-09-05T00:02:00Z'));
  assert.equal(toEpochMs('2026-09-05T09:02:00-0530'), toEpochMs('2026-09-05T14:32:00Z'));
});

test('truncates sub-millisecond precision instead of failing', () => {
  assert.equal(toEpochMs('2026-09-05T09:02:00.123456789Z'), toEpochMs('2026-09-05T09:02:00.123Z'));
  assert.equal(toEpochMs('2026-09-05T09:02:00.1Z'), toEpochMs('2026-09-05T09:02:00.100Z'));
});

test('a timestamp with no offset is read as UTC, not as local time', () => {
  assert.equal(toEpochMs('2026-09-05T09:02:00'), toEpochMs('2026-09-05T09:02:00Z'));
  assert.equal(toEpochMs('2026-09-05'), toEpochMs('2026-09-05T00:00:00Z'));
});

test('accepts Date and epoch millis', () => {
  const date = new Date('2026-09-05T09:02:00Z');
  assert.equal(toEpochMs(date), date.getTime());
  assert.equal(toEpochMs(date.getTime()), date.getTime());
  assert.equal(toEpochMs(new Date('nope')), null);
});

test('rejects values that are not timestamps', () => {
  for (const value of [null, undefined, '', 'yesterday', '05/09/2026', {}, [], NaN, Infinity]) {
    assert.equal(toEpochMs(value), null, `expected null for ${JSON.stringify(value)}`);
  }
});

test('rejects a date that does not exist rather than rolling it over', () => {
  assert.equal(toEpochMs('2026-02-31'), null);
  assert.equal(toEpochMs('2026-13-01'), null);
  assert.equal(toEpochMs('2024-02-29'), Date.UTC(2024, 1, 29));
});

test('toUtcIso canonicalizes any accepted notation', () => {
  assert.equal(toUtcIso('2026-09-05T18:02:00+09:00'), '2026-09-05T09:02:00.000Z');
  assert.equal(toUtcIso('2026-09-05T09:02:00.000+0000'), '2026-09-05T09:02:00.000Z');
  assert.equal(toUtcIso('not a date'), null);
});

test('an unusable cutoff or timestamp admits the item instead of hiding it', () => {
  assert.equal(isAfter('2026-09-05T09:02:00Z', null), true);
  assert.equal(isAfter('2026-09-05T09:02:00Z', 'garbage'), true);
  assert.equal(isAfter(null, '2026-09-05T09:02:00Z'), true);
});

test('isAfter is strict at the boundary', () => {
  const at = '2026-09-05T09:02:00Z';
  assert.equal(isAfter(at, at), false);
  assert.equal(isAfter('2026-09-05T09:02:00.001Z', at), true);
});

test('byTimestamp sorts across mixed notations', () => {
  const items = [
    { createdAt: '2026-09-05T09:02:00Z' },
    { createdAt: '2026-09-05T09:00:00+09:00' },
    { createdAt: '2026-09-05T18:03:00+09:00' },
  ];
  assert.deepEqual(
    [...items].sort(byTimestamp()).map((i) => i.createdAt),
    ['2026-09-05T09:00:00+09:00', '2026-09-05T09:02:00Z', '2026-09-05T18:03:00+09:00'],
  );
});
