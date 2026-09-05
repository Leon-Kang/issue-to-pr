import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { ErrorCode, fail } from '../errors.js';
import {
  DEFAULT_CONFIG,
  REPO_ALLOWED_KEYS,
  REPO_FORBIDDEN_FIELDS,
  ENV_MAP,
  BOOLEAN_PATHS,
} from './defaults.js';

export const REPO_CONFIG_FILE = '.issue-to-pr.json';
export const REPO_LOCAL_CONFIG_FILE = '.issue-to-pr.local.json';

/** Injectable filesystem, so tests never touch disk. */
const realFs = {
  read(file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  exists(file) {
    return existsSync(file);
  },
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getPath(target, dotted) {
  return dotted.split('.').reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), target);
}

function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  const last = keys.pop();
  let node = target;
  for (const key of keys) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key];
  }
  node[last] = value;
}

/**
 * Deep merge that also records where each leaf came from, so `config show` can
 * explain a surprising value instead of just printing it.
 * Arrays and scalars replace; objects merge.
 */
function mergeInto(target, patch, source, provenance, prefix = '') {
  for (const [key, value] of Object.entries(patch)) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value) && isPlainObject(target[key])) {
      mergeInto(target[key], value, source, provenance, dotted);
    } else if (value !== undefined) {
      target[key] = isPlainObject(value) ? structuredClone(value) : value;
      provenance[dotted] = source;
    }
  }
}

function parseJson(text, file) {
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(ErrorCode.CONFIG_INVALID, `${file} is not valid JSON: ${error.message}`, { file });
  }
}

/** Walks up from `cwd` looking for a `.git` entry. Works for worktrees, where `.git` is a file. */
export function findRepoRoot(cwd, fs = realFs) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.exists(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function globalConfigPath(env = process.env) {
  if (env.I2PR_CONFIG) return env.I2PR_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config');
  return path.join(base, 'issue-to-pr', 'config.json');
}

/**
 * Strips anything a repository file is not allowed to set.
 *
 * Rejected keys are reported rather than silently dropped: a contributor who
 * wrote a setting deserves to know it had no effect. They are not fatal, because
 * one bad field in a shared file should not stop everyone from working.
 */
export function sanitizeRepoConfig(raw, file) {
  const warnings = [];
  if (!isPlainObject(raw)) {
    fail(ErrorCode.CONFIG_INVALID, `${file} must contain a JSON object`, { file });
  }

  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$schema') continue;
    if (!REPO_ALLOWED_KEYS.has(key)) {
      warnings.push(`${file}: ignoring "${key}" — a repository config may only set ${[...REPO_ALLOWED_KEYS].join(', ')}`);
      continue;
    }
    clean[key] = value;
  }

  const scrub = (node, trail) => {
    if (!isPlainObject(node)) return;
    for (const key of Object.keys(node)) {
      const dotted = trail ? `${trail}.${key}` : key;
      if (REPO_FORBIDDEN_FIELDS.has(key)) {
        warnings.push(`${file}: ignoring "${dotted}" — credentials and tracker sites are user-level settings`);
        delete node[key];
        continue;
      }
      scrub(node[key], dotted);
    }
  };
  scrub(clean, '');

  return { config: clean, warnings };
}

function coerce(dotted, value) {
  if (!BOOLEAN_PATHS.has(dotted)) return value;
  const lowered = String(value).toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
  if (['false', '0', 'no', 'off'].includes(lowered)) return false;
  fail(ErrorCode.CONFIG_INVALID, `expected a boolean for ${dotted}, got "${value}"`, { path: dotted });
}

function envPatch(env) {
  const patch = {};
  for (const [variable, dotted] of Object.entries(ENV_MAP)) {
    const value = env[variable];
    if (value === undefined || value === '') continue;
    setPath(patch, dotted, coerce(dotted, value));
  }
  return patch;
}

function flagPatch(flags) {
  const patch = {};
  for (const [dotted, value] of Object.entries(flags)) {
    if (value === undefined) continue;
    setPath(patch, dotted, coerce(dotted, value));
  }
  return patch;
}

/**
 * Resolves the effective configuration.
 *
 * Precedence, lowest to highest: defaults, user config, repo config,
 * repo-local config, environment, CLI flags.
 *
 * `flags` is keyed by dotted config path, e.g. { 'repo.targetBranch': 'main' }.
 */
export function resolveConfig({ cwd = process.cwd(), env = process.env, flags = {}, fs = realFs } = {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  const provenance = {};
  const warnings = [];
  const sources = { defaults: '<defaults>' };

  const userFile = globalConfigPath(env);
  const userText = fs.read(userFile);
  if (userText !== null) {
    sources.user = userFile;
    mergeInto(config, parseJson(userText, userFile), userFile, provenance);
  }

  const repoRoot = findRepoRoot(cwd, fs);
  if (repoRoot) {
    for (const name of [REPO_CONFIG_FILE, REPO_LOCAL_CONFIG_FILE]) {
      const file = path.join(repoRoot, name);
      const text = fs.read(file);
      if (text === null) continue;
      const sanitized = sanitizeRepoConfig(parseJson(text, file), name);
      warnings.push(...sanitized.warnings);
      sources[name === REPO_CONFIG_FILE ? 'repo' : 'repoLocal'] = file;
      mergeInto(config, sanitized.config, name, provenance);
    }
  }

  mergeInto(config, envPatch(env), '<env>', provenance);
  mergeInto(config, flagPatch(flags), '<flag>', provenance);

  return { config, provenance, warnings, repoRoot, sources };
}

export { getPath, setPath, isPlainObject };
