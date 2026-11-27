#!/usr/bin/env node
/**
 * Installs the skill into one or more agent skill directories.
 *
 * Interactive only when a human asks for it. `--all --yes` and `--target` exist
 * so this can run from CI or from an agent, which cannot answer a prompt — the
 * reason the predecessor's `read -rp` installer could not be automated.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_NAME = 'issue-to-pr';
const PAYLOAD = ['SKILL.md', 'references', 'lib', 'bin', 'docs'];

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) flags[name] = true;
    else {
      flags[name] = next;
      index += 1;
    }
  }
  return flags;
}

function candidates() {
  const home = homedir();
  const found = [];

  for (const [directory, label] of [
    ['.cursor', 'Cursor'],
    ['.claude', 'Claude Code'],
    ['.codex', 'Codex CLI'],
    ['.agents', 'agents (shared)'],
  ]) {
    if (existsSync(path.join(home, directory))) {
      found.push({ path: path.join(home, directory, 'skills', SKILL_NAME), label: `${label} (global)` });
    }
  }

  try {
    // stderr is discarded: outside a repository git complains, and that
    // complaint is not the user's problem — it just means no project target.
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (root) found.push({ path: path.join(root, '.agents', 'skills', SKILL_NAME), label: `project (${root})` });
  } catch {
    // Not inside a repository; a project-level install is simply not offered.
  }

  return found;
}

function install(target) {
  const upgrade = existsSync(path.join(target, 'SKILL.md'));
  mkdirSync(target, { recursive: true });

  for (const entry of PAYLOAD) {
    const source = path.join(PACKAGE_DIR, entry);
    if (!existsSync(source)) continue;
    const destination = path.join(target, entry);
    // Directories are replaced rather than merged, so a file removed upstream
    // does not linger and get read as current.
    if (statSync(source).isDirectory() && existsSync(destination)) rmSync(destination, { recursive: true });
    cpSync(source, destination, { recursive: true });
  }

  const stale = ['scripts', '.env', '.env.example'].filter((entry) => existsSync(path.join(target, entry)));
  return { target, upgrade, stale };
}

const flags = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
  process.stdout.write(`issue-to-pr installer

USAGE
  npx @liangnkang/issue-to-pr                  Pick a target interactively
  npx @liangnkang/issue-to-pr --all --yes      Install to every detected target, no prompts
  npx @liangnkang/issue-to-pr --target PATH    Install to an explicit directory
  npx @liangnkang/issue-to-pr --list           List detected targets as JSON

NOTES
  Configuration lives in ~/.config/issue-to-pr/config.json and in each
  repository's .issue-to-pr.json, so it is never overwritten by an install.
`);
  process.exit(0);
}

const targets = candidates();

if (flags.list) {
  process.stdout.write(`${JSON.stringify(targets, null, 2)}\n`);
  process.exit(0);
}

let chosen = [];

if (flags.target) {
  chosen = [{ path: path.resolve(String(flags.target)), label: 'explicit' }];
} else if (flags.all) {
  chosen = targets;
} else if (targets.length === 0) {
  process.stderr.write('No agent skill directory was detected. Pass --target PATH.\n');
  process.exit(1);
} else if (flags.yes) {
  chosen = [targets[0]];
} else {
  process.stdout.write('\nInstall targets:\n\n');
  targets.forEach((target, index) => {
    process.stdout.write(`  ${index + 1}) ${target.label}\n     ${target.path}\n`);
  });
  process.stdout.write('  a) all\n  q) quit\n\n');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Choose [1-${targets.length}/a/q]: `)).trim().toLowerCase();
  rl.close();

  if (answer === 'q' || answer === '') process.exit(0);
  else if (answer === 'a') chosen = targets;
  else {
    const index = Number(answer);
    if (!Number.isInteger(index) || index < 1 || index > targets.length) {
      process.stderr.write('Invalid choice.\n');
      process.exit(1);
    }
    chosen = [targets[index - 1]];
  }
}

process.stdout.write('\n');
for (const target of chosen) {
  const result = install(target.path);
  process.stdout.write(`${result.upgrade ? 'Upgraded' : 'Installed'} ${result.target}\n`);
  for (const entry of result.stale) {
    process.stdout.write(`  note: ${entry} is left over from an older layout and is no longer read\n`);
  }
}

/** Looks for the CLI on PATH without spawning a shell, so this works on Windows too. */
const onPath = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter(Boolean)
  .some((directory) => ['i2pr', 'i2pr.cmd', 'i2pr.exe'].some((name) => existsSync(path.join(directory, name))));

process.stdout.write(`
Next:
  1. ${onPath ? 'i2pr is on PATH.' : 'Optional: npm i -g @liangnkang/issue-to-pr, so the CLI is simply "i2pr".'}
  2. i2pr config init --id NAME --type jira --site https://your-site.atlassian.net \\
       --email you@example.com --token-env YOUR_TOKEN_VAR
  3. In a repository: i2pr repo detect && i2pr toolchain detect
  4. Tell your agent: "show my issues"
`);
