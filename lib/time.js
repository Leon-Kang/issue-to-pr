/**
 * Timestamp normalization.
 *
 * Feedback cutoffs compare a git commit date against tracker and forge
 * timestamps, which arrive in three different shapes:
 *
 *   git       2026-09-05T18:02:00+09:00   ISO 8601 with a colon in the offset
 *   Jira      2026-09-05T09:02:00.000+0000   ISO 8601 without the colon
 *   GitHub    2026-09-05T09:02:00Z        UTC designator
 *
 * All three can denote the same instant, so they must be compared as instants.
 * Comparing them as strings — which is what a lexical `>` in a shell or jq
 * filter does — silently drops feedback whenever the offsets differ.
 *
 * Parsing is done by hand rather than through Date.parse because an offset
 * without a colon is outside the ES date-time string grammar, and engines are
 * only required to handle it via an implementation-defined fallback.
 */

const TIMESTAMP = new RegExp(
  '^(\\d{4})-(\\d{2})-(\\d{2})' + // date
    '(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2}))?(?:\\.(\\d{1,9}))?' + // time
    '(Z|[+-]\\d{2}:?\\d{2})?)?$', // offset
  'i',
);

function offsetMinutes(offset) {
  if (!offset) return null;
  if (offset.toUpperCase() === 'Z') return 0;
  const sign = offset[0] === '-' ? -1 : 1;
  const digits = offset.slice(1).replace(':', '');
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
}

/**
 * Returns epoch milliseconds, or null when the value is not a timestamp.
 *
 * A value with no offset is read as UTC. That is a choice, not a detail: reading
 * it as local time would make the same input mean different instants on two
 * machines, and every producer here either includes an offset or speaks UTC.
 */
export function toEpochMs(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  const match = TIMESTAMP.exec(value.trim());
  if (!match) return null;

  const [, year, month, day, hour, minute, second, fraction, offset] = match;
  const millis = fraction ? Number(fraction.padEnd(3, '0').slice(0, 3)) : 0;

  const utc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour ?? 0),
    Number(minute ?? 0),
    Number(second ?? 0),
    millis,
  );
  if (Number.isNaN(utc)) return null;

  // Reject impossible calendar dates that Date.UTC would roll over silently,
  // so "2026-02-31" is a parse failure rather than March 3rd.
  const rolled = new Date(utc);
  if (rolled.getUTCMonth() !== Number(month) - 1 || rolled.getUTCDate() !== Number(day)) {
    return null;
  }

  return utc - (offsetMinutes(offset) ?? 0) * 60_000;
}

/** Canonical UTC representation, or null. Useful for stable JSON output. */
export function toUtcIso(value) {
  const ms = toEpochMs(value);
  return ms == null ? null : new Date(ms).toISOString();
}

/** True when `value` is strictly later than `cutoff`. An unparsable cutoff admits everything. */
export function isAfter(value, cutoff) {
  const cutoffMs = toEpochMs(cutoff);
  if (cutoffMs == null) return true;
  const valueMs = toEpochMs(value);
  // An item with no usable timestamp is kept: dropping it would hide feedback.
  if (valueMs == null) return true;
  return valueMs > cutoffMs;
}

/** Ascending comparator for objects carrying a timestamp field. */
export function byTimestamp(field = 'createdAt') {
  return (a, b) => (toEpochMs(a?.[field]) ?? 0) - (toEpochMs(b?.[field]) ?? 0);
}
