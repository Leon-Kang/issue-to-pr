import { ErrorCode, fail } from './errors.js';

export const GLOBAL_FLAGS = new Set(['format', 'cwd', 'help', 'set']);

export const DEFAULT_BOOLEAN_FLAGS = new Set([
  'help',
  'force',
  'default',
  'include-resolved',
  'include-self',
  'draft',
  'comments',
  'dry-run',
  'all',
  'yes',
  'list',
]);

function parseBoolLiteral(raw, flagName) {
  const lowered = String(raw).toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
  if (['false', '0', 'no', 'off'].includes(lowered)) return false;
  fail(ErrorCode.INVALID_INPUT, `expected true or false for --${flagName}, got "${raw}"`);
}

function recordOverride(overrides, spec) {
  const eq = String(spec ?? '').indexOf('=');
  if (eq <= 0) {
    fail(ErrorCode.INVALID_INPUT, `--set requires path=value (got "${spec ?? ''}")`);
  }
  const key = spec.slice(0, eq).trim();
  const value = spec.slice(eq + 1);
  if (!key) fail(ErrorCode.INVALID_INPUT, `--set requires a non-empty config path`);
  overrides[key] = value;
}

/**
 * Parses CLI argv without guessing whether an unknown flag takes a value.
 *
 * Supports `--flag value`, `--flag=value`, `--no-flag`, `-h`, and repeatable
 * `--set path=value` / `--set=path=value`. Boolean flags never consume a
 * following positional argument.
 */
export function parseArgs(argv, { booleanFlags = DEFAULT_BOOLEAN_FLAGS } = {}) {
  const positional = [];
  const flags = {};
  const overrides = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token.length > 1) {
        fail(ErrorCode.INVALID_INPUT, `unknown short option "${token}". Use long flags (run with --help).`);
      }
      positional.push(token);
      continue;
    }

    const body = token.slice(2);
    const eqIndex = body.indexOf('=');
    const rawName = eqIndex === -1 ? body : body.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : body.slice(eqIndex + 1);

    if (!rawName) {
      fail(ErrorCode.INVALID_INPUT, `invalid option "${token}"`);
    }

    if (rawName === 'set') {
      if (inlineValue !== undefined) {
        recordOverride(overrides, inlineValue);
      } else {
        const next = argv[++index];
        if (next === undefined) fail(ErrorCode.INVALID_INPUT, '--set requires path=value');
        recordOverride(overrides, next);
      }
      continue;
    }

    if (rawName.startsWith('no-')) {
      const target = rawName.slice(3);
      if (inlineValue !== undefined) {
        fail(ErrorCode.INVALID_INPUT, `--${rawName} does not take a value`);
      }
      flags[target] = false;
      continue;
    }

    if (booleanFlags.has(rawName)) {
      flags[rawName] = inlineValue === undefined ? true : parseBoolLiteral(inlineValue, rawName);
      continue;
    }

    if (inlineValue !== undefined) {
      flags[rawName] = inlineValue;
      continue;
    }

    const next = argv[index + 1];
    if (next === undefined || (next.startsWith('--') && next !== '--')) {
      flags[rawName] = true;
    } else {
      flags[rawName] = next;
      index += 1;
    }
  }

  return { positional, flags, overrides };
}

/** Rejects unknown flags, missing flag values, and invalid `--format` values with actionable usage. */
export function validateFlags(flags, allowed = [], usageLine = '', { booleanFlags = DEFAULT_BOOLEAN_FLAGS } = {}) {
  const permitted = new Set([...GLOBAL_FLAGS, ...allowed]);
  const suffix = usageLine ? `\n  usage: ${usageLine}` : '';
  for (const name of Object.keys(flags)) {
    if (!permitted.has(name)) {
      fail(ErrorCode.INVALID_INPUT, `unknown option "--${name}".${suffix}`);
    }
    if (flags[name] === true && !booleanFlags.has(name)) {
      fail(ErrorCode.INVALID_INPUT, `--${name} requires a value.${suffix}`);
    }
  }
  if (flags.format !== undefined && flags.format !== 'text' && flags.format !== 'json') {
    fail(ErrorCode.INVALID_INPUT, `--format must be "text" or "json" (got "${flags.format}")`);
  }
}
